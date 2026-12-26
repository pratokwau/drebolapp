// Drebol VPN desktop — macOS 0.3.5 / Windows 0.1.2
// Свой интерфейс (Electron), внутри готовое ядро sing-box.
// Подписка Drebol запрашивается как SFA (sing-box клиент): панель Remnawave
// отдаёт готовый sing-box JSON с серверами FI/DE/FR и Автовыбором.
// Подключение прототипа — системный прокси macOS на mixed-inbound sing-box
// (127.0.0.1:2412). TUN/NetworkExtension — следующий шаг, ему нужны
// подпись Apple Developer и entitlement.
let electron = null;
try { electron = require('electron'); } catch {}
// Вне Electron (юнит-тесты в node) electron — строка-путь, не объект.
const { app, BrowserWindow, ipcMain, shell, safeStorage, Menu, Tray, nativeImage } =
  (electron && typeof electron === 'object') ? electron : {};
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const net = require('net');
const crypto = require('crypto');

const PROXY_PORT = 2412;
const XRAY_PORT = 2413;
const CLASH_PORT = 2414;  // clash_api sing-box: живая скорость трафика
let win = null;
let core = null;          // процесс sing-box
let xrayCore = null;      // процесс xray (только CDN-варианты -2)
let xrayProfiles = {};    // tag -> xray outbound'ы профиля -2
let routingInfo = null;   // {directSuffixes, blockSuffixes} из xray-шаблона подписки
let config = null;        // sing-box JSON из подписки
let servers = [];         // [{tag, type}]
let connectedTag = null;
let connectedAt = null;   // момент подключения (таймер в интерфейсе)
let proxyService = null;  // сетевой сервис, на котором включили прокси
let isQuitting = false;   // Cmd+Q/выход: крестик окна только прячет в фон
let lastSubRefreshAt = 0; // когда подписка последний раз успешно обновилась
let tray = null;
const IS_WIN = process.platform === 'win32';
const PLATFORM = IS_WIN ? 'windows' : 'mac';
const OS_NAME = IS_WIN ? 'Windows' : 'macOS';

const userDir = () => (app ? app.getPath('userData')
  : require('os').tmpdir() + '/drebol-test');
// Все каналы вызываются из preload через ipcRenderer.invoke и возвращают
// значение — регистрируем именно ipcMain.handle (не on).
const onIpc = (channel, fn) => { if (ipcMain) ipcMain.handle(channel, fn); };
const settingsFile = () => path.join(userDir(), 'settings.json');

let settingsCache = null;
function readSettings() {
  if (settingsCache) return settingsCache;
  try { settingsCache = JSON.parse(fs.readFileSync(settingsFile(), 'utf8')); }
  catch { settingsCache = {}; }
  return settingsCache;
}
function writeSettings(s) {
  settingsCache = s;
  fs.mkdirSync(userDir(), { recursive: true });
  fs.writeFileSync(settingsFile(), JSON.stringify(s, null, 2));
}
// Настройки пользователя (settings.json рядом с hwid):
// ruDirect — российские сайты напрямую (по умолчанию вкл),
// autoLaunch — автозапуск при входе в macOS,
// autoUpdateCheck — автопроверка обновлений приложения (по умолчанию вкл).
function prefs() {
  const s = readSettings();
  return {
    ruDirect: s.ruDirect !== false,
    autoLaunch: s.autoLaunch === true,
    autoUpdateCheck: s.autoUpdateCheck !== false,
  };
}
function setPref(key, value) {
  const s = readSettings(); s[key] = value; writeSettings(s);
  return prefs();
}
function hwid() {
  const s = readSettings();
  if (!s.hwid) { s.hwid = (IS_WIN ? 'drebol-win-' : 'drebol-mac-') + crypto.randomBytes(6).toString('hex'); writeSettings(s); }
  return s.hwid;
}

// Человеческое имя устройства для панели/кабинета вместо generic «SFA»:
// модель Мака + имя компьютера, например «MacBook Air · MacBook-Maxim».
let deviceInfoCache = null;
function deviceInfo() {
  if (deviceInfoCache) return deviceInfoCache;
  const os = require('os');
  if (IS_WIN) {
    const host = os.hostname();
    deviceInfoCache = { model: 'Windows',
      name: host ? `Windows · ${host}` : 'Windows', osVersion: os.release() };
    return deviceInfoCache;
  }
  let model = readSettings().deviceModel || '';
  if (!model) {
    try {
      model = require('child_process')
        .execFileSync('/usr/sbin/sysctl', ['-n', 'hw.model'], { timeout: 1000 })
        .toString().trim();
      if (model) { const st = readSettings(); st.deviceModel = model; writeSettings(st); }
    } catch {}
  }
  const pretty = {
    MacBookAir: 'MacBook Air', MacBookPro: 'MacBook Pro',
    Macmini: 'Mac mini', iMac: 'iMac', MacPro: 'Mac Pro', MacStudio: 'Mac Studio',
  };
  const family = Object.keys(pretty).find((k) => model.startsWith(k));
  const modelName = family ? pretty[family] : (model || 'Mac');
  const host = os.hostname().replace(/\.local$/, '');
  deviceInfoCache = {
    model: modelName,
    name: host && host !== modelName ? `${modelName} · ${host}` : `${modelName} · macOS`,
    osVersion: os.release(),
  };
  return deviceInfoCache;
}

function corePath() {
  const candidates = [
    path.join(process.resourcesPath || '', 'core', IS_WIN ? 'sing-box.exe' : 'sing-box'),
    path.join(__dirname, 'core', IS_WIN ? 'sing-box.exe' : 'sing-box'),
    path.join(__dirname, 'windows', 'core', 'sing-box.exe'),
  ];
  return candidates.find((p) => fs.existsSync(p)) || candidates[0];
}

// Зеркало подписки и кабинета через Германию: Финляндия (sub/key/cab)
// может быть в бане ТСПУ у провайдера, тогда напрямую не грузится
// ничего и не подключается ни одна страна. denode1.drbl.tech —
// немецкий IP с валидным сертификатом, nginx проксирует на Финляндию.
const MIRROR = 'https://denode1.drbl.tech';
function mirrorSubUrl(url) {
  try {
    const u = new URL(url);
    if (['sub.drbl.tech', 'key.drbl.tech'].includes(u.hostname)) {
      return MIRROR + '/mirror-sub' + u.pathname + u.search;
    }
  } catch {}
  return null;
}
async function fetchSubscription(url, ua) {
  try {
    return await fetchSubscriptionOnce(url, ua);
  } catch (e) {
    const m = mirrorSubUrl(url);
    if (!m) throw e;
    return fetchSubscriptionOnce(m, ua);
  }
}
function fetchSubscriptionOnce(url, ua, redirects = 0) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: {
        'User-Agent': ua || `SFA/1.11.0 (Drebol VPN ${OS_NAME})`,
        'x-hwid': hwid(),
        'x-device-os': OS_NAME,
        'x-ver-os': deviceInfo().osVersion,
        'x-device-model': deviceInfo().name,
      },
      timeout: 8000,
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (redirects >= 5) { res.resume(); return reject(new Error('Подписка зациклила редиректы')); }
        return resolve(fetchSubscriptionOnce(res.headers.location, ua, redirects + 1));
      }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error('Панель ответила ' + res.statusCode));
        try {
          // profile-update-interval — часы автообновления, которые отдаёт
          // сама подписка (Remnawave); клиент обновляется по этому интервалу.
          const hours = parseFloat(res.headers['profile-update-interval']);
          resolve({ config: JSON.parse(body),
                    updateIntervalHours: hours > 0 ? hours : null });
        }
        catch { reject(new Error('Подписка отдала не sing-box конфиг. Проверь ссылку.')); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('Тайм-аут запроса подписки')));
    req.on('error', reject);
  });
}

function parseServers(cfg) {
  const out = (cfg.outbounds || []).filter(
    (o) => o.tag && !['selector', 'direct', 'block', 'dns'].includes(o.type));
  return out.map((o) => ({
    tag: o.tag,
    type: o.tag.includes('Автовыбор') ? 'авто' : o.type,
    host: o.server || null,
    port: o.server_port || null,
    transport: o.transport?.type || null,
  }));
}

// Автообновление подписки по интервалу из её заголовков.
let subUpdateTimer = null;
let subUpdateIntervalHours = null;
function scheduleSubAutoUpdate() {
  if (subUpdateTimer) { clearInterval(subUpdateTimer); subUpdateTimer = null; }
  if (!subUpdateIntervalHours) return;
  const ms = Math.max(5 * 60 * 1000, subUpdateIntervalHours * 3600 * 1000);
  subUpdateTimer = setInterval(async () => {
    try { await refreshSubscription(); sendAuth(); }
    catch { /* сеть моргнула — следующий интервал */ }
  }, ms);
}
async function applySubscription(url) {
  // SFA и Happ запрашиваем параллельно: раньше два запроса шли друг за
  // другом и холодный старт платил два RTT подряд.
  const [r, xr] = await Promise.all([
    fetchSubscription(url),
    fetchSubscription(url, `Happ/2.0 (Drebol VPN ${OS_NAME})`).catch(() => null),
  ]);
  const prev = { config, xrayProfiles, routingInfo, servers,
                 subUpdateIntervalHours };
  try {
  config = r.config;
  subUpdateIntervalHours = r.updateIntervalHours;
  scheduleSubAutoUpdate();
  // Второй запрос той же подписки как Happ: панель отдаёт xray-шаблон,
  // где есть CDN-варианты -2 (VLESS XHTTP packet-up — sing-box этот
  // транспорт не умеет, поэтому -2 обслуживает второе ядро xray)
  // и роутинг RU-direct, которого в sing-box-шаблоне нет.
  xrayProfiles = {}; routingInfo = null;
  if (xr) { try { parseXraySubscription(xr.config); } catch {} }
  servers = mergeServers(parseServers(config));
  // Снимок списка серверов (без ключей конфига): следующий старт сразу
  // покажет главный экран из кэша, сеть догонит в фоне.
  const st = readSettings(); st.serversCache = servers; writeSettings(st);
  // Кэш конфига на диск: рестарт приложения при забаненной Финляндии
  // не должен убивать подключение ко всем странам.
  try {
    fs.mkdirSync(userDir(), { recursive: true });
    fs.writeFileSync(path.join(userDir(), 'config-cache.json'),
      JSON.stringify({ config, xrayProfiles, routingInfo, servers, savedAt: Date.now() }),
      { mode: 0o600 });
  } catch {}
  } catch (e) {
    // Ошибка обновления никогда не ломает уже сохранённый конфиг:
    // подключение по кэшу обязано продолжать работать.
    ({ config, xrayProfiles, routingInfo, servers,
       subUpdateIntervalHours } = prev);
    throw e;
  }
  lastSubRefreshAt = Date.now();
  return r;
}

function parseXraySubscription(profiles) {
  if (!Array.isArray(profiles)) return;
  for (const prof of profiles) {
    const tag = prof.remarks;
    if (!tag) continue;
    const outs = prof.outbounds || [];
    const isCdn = outs.some((o) => o.streamSettings?.network === 'xhttp');
    if (isCdn) xrayProfiles[tag] = outs;
    if (!routingInfo && prof.routing?.rules) {
      const direct = new Set(['ru', 'su', 'xn--p1ai', 'moscow', 'tatar']);
      const block = new Set();
      for (const rule of prof.routing.rules) {
        for (const d of rule.domain || []) {
          if (d.startsWith('domain:')) {
            (rule.outboundTag === 'block' ? block : direct).add(d.slice(7));
          }
        }
      }
      routingInfo = { directSuffixes: [...direct], blockSuffixes: [...block] };
    }
  }
}

function mergeServers(singServers) {
  const byTag = new Map(singServers.map((s) => [s.tag, s]));
  for (const [tag, outs] of Object.entries(xrayProfiles)) {
    if (byTag.has(tag)) continue;
    const v = outs.find((o) => o.protocol === 'vless');
    const addr = v?.settings?.vnext?.[0]?.address || v?.settings?.address;
    const port = v?.settings?.vnext?.[0]?.port || v?.settings?.port;
    byTag.set(tag, { tag, type: 'cdn', host: addr || null, port: port || 443, transport: 'xhttp' });
  }
  // Порядок: Автовыбор, затем по странам -1/-2/-3.
  const order = (t) => t.includes('Автовыбор') ? 0
    : t.includes('Финляндия') ? 10 : t.includes('Германия') ? 20
    : t.includes('Франция') ? 30 : 40;
  const num = (t) => { const m = t.match(/-\s*(\d)/); return m ? +m[1] : 0; };
  return [...byTag.values()].sort((a, b) =>
    order(a.tag) - order(b.tag) || num(a.tag) - num(b.tag));
}

function buildRunConfig(cfg, tag, opts = {}) {
  const ruDirect = opts.ruDirect !== false;
  const c = JSON.parse(JSON.stringify(cfg));
  // Прототип без root: TUN убираем, остаётся mixed-inbound для системного прокси.
  c.inbounds = (c.inbounds || []).filter((i) => i.type !== 'tun');
  if (!c.inbounds.some((i) => i.type === 'mixed')) {
    c.inbounds.push({ type: 'mixed', tag: 'mixed-in', listen: '127.0.0.1', listen_port: PROXY_PORT });
  } else {
    c.inbounds.forEach((i) => { if (i.type === 'mixed') { i.listen = '127.0.0.1'; i.listen_port = PROXY_PORT; } });
  }
  // Панель отдаёт «Автовыбор» заглушкой shadowsocks 12345:1234 — для
  // sing-box собираем настоящий urltest по реальным серверам.
  const real = (c.outbounds || []).filter(
    (o) => ['vless', 'hysteria2'].includes(o.type)).map((o) => o.tag);
  c.outbounds = (c.outbounds || []).map((o) =>
    (o.tag && o.tag.includes('Автовыбор'))
      ? { type: 'urltest', tag: o.tag, outbounds: real,
          url: 'https://www.gstatic.com/generate_204', interval: '3m', tolerance: 50 }
      : o);
  // CDN-вариант -2 живёт в xray на 127.0.0.1:XRAY_PORT, sing-box
  // ходит в него socks-outbound'ом — роутинг и прокси единые.
  const isCdn = !!xrayProfiles[tag];
  c.outbounds.push({ type: 'socks', tag: 'cdn-xray', server: '127.0.0.1',
                     server_port: XRAY_PORT, version: '5' });
  if (!c.outbounds.some((o) => o.tag === 'block')) {
    c.outbounds.push({ type: 'block', tag: 'block' });
  }
  const selector = (c.outbounds || []).find((o) => o.type === 'selector');
  if (selector) {
    selector.outbounds = [...new Set([...(selector.outbounds || []), 'cdn-xray'])];
    selector.default = isCdn ? 'cdn-xray' : tag;
  }
  // Роутинг из подписки (xray-шаблон): русские сайты напрямую,
  // остальное через VPN. В sing-box-шаблоне панели этих правил нет,
  // поэтому собираем сами: суффиксы из подписки + rule_set
  // geosite-category-ru / geoip-ru.
  const directSuffixes = routingInfo?.directSuffixes ||
    ['ru', 'su', 'xn--p1ai', 'moscow', 'tatar'];
  const blockSuffixes = routingInfo?.blockSuffixes || [];
  c.route = c.route || {};
  c.route.auto_detect_interface = true;
  // rule_set лежат в бандле: ядро не должно зависеть от доступности
  // GitHub при старте (initial rule-set failure роняет sing-box).
  const ruleFile = (name) => {
    const candidates = [
      path.join(process.resourcesPath || '', 'core', name),
      path.join(__dirname, 'core', name),
      path.join(__dirname, 'windows', 'core', name),
    ];
    return candidates.find((x) => fs.existsSync(x)) || candidates[0];
  };
  c.route.rule_set = [
    { tag: 'geosite-category-ru', type: 'local', format: 'binary',
      path: ruleFile('geosite-category-ru.srs') },
    { tag: 'geoip-ru', type: 'local', format: 'binary',
      path: ruleFile('geoip-ru.srs') },
  ];
  c.route.rules = [
    { action: 'sniff' },
    { action: 'hijack-dns', protocol: 'dns' },
    { ip_is_private: true, outbound: 'direct' },
    ...(blockSuffixes.length
      ? [{ domain_suffix: blockSuffixes, outbound: 'block' }] : []),
    // Тумблер «Российские сайты напрямую»: выкл — всё через VPN.
    ...(ruDirect ? [
      { domain_suffix: directSuffixes, outbound: 'direct' },
      { rule_set: ['geosite-category-ru', 'geoip-ru'], outbound: 'direct' },
    ] : []),
  ];
  c.route.final = selector ? selector.tag : (isCdn ? 'cdn-xray' : tag);
  // RU-домены резолвим локально, остальные — как в подписке.
  if (ruDirect && c.dns && Array.isArray(c.dns.rules)) {
    c.dns.rules = [
      { domain_suffix: directSuffixes, server: 'local' },
      { rule_set: 'geosite-category-ru', server: 'local' },
      ...c.dns.rules,
    ];
  }
  // Bootstrap-резолвер доменов нод — системный DNS Мака: надёжнее, чем
  // UDP до 1.1.1.1, который часть провайдеров режет.
  if (c.dns && Array.isArray(c.dns.servers)) {
    c.dns.servers = c.dns.servers.map((s) =>
      s.tag === 'local' ? { tag: 'local', type: 'local' } : s);
  }
  // clash_api — честный замер скорости: /traffic отдаёт байт/с
  // загрузки и отдачи ядра раз в секунду. Только localhost.
  c.experimental = c.experimental || {};
  c.experimental.clash_api = { external_controller: '127.0.0.1:' + CLASH_PORT };
  // Панель отдаёт cache_file относительным путём (remnawave.db): ядро
  // пытается создать его в текущем каталоге, а бандл приложения read-only
  // — FATAL «open remnawave.db: read-only file system». Кэш — только в
  // userData, абсолютным путём.
  c.experimental.cache_file = {
    enabled: true,
    path: path.join(userDir(), 'cache.db'),
    store_fakeip: true,
  };
  // independent_cache deprecated в sing-box 1.14 — убираем, где бы ни стоял.
  const stripDeprecated = (o) => {
    if (!o || typeof o !== 'object') return;
    delete o.independent_cache;
    Object.values(o).forEach(stripDeprecated);
  };
  stripDeprecated(c.dns);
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

const WIN_PROXY_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
async function regQuery(name) {
  const r = await run('reg.exe', ['query', WIN_PROXY_KEY, '/v', name]);
  const m = r.out.match(new RegExp(name + '\\s+REG_\\w+\\s+(.+)'));
  return m ? m[1].trim() : null;
}
async function setWindowsProxy(on) {
  const st = readSettings();
  if (on) {
    if (!st.prevWinProxy) {
      st.prevWinProxy = {
        enable: await regQuery('ProxyEnable'),
        server: await regQuery('ProxyServer'),
        override: await regQuery('ProxyOverride'),
      };
      writeSettings(st);
    }
    await run('reg.exe', ['add', WIN_PROXY_KEY, '/v', 'ProxyServer', '/t', 'REG_SZ', '/d', `127.0.0.1:${PROXY_PORT}`, '/f']);
    await run('reg.exe', ['add', WIN_PROXY_KEY, '/v', 'ProxyOverride', '/t', 'REG_SZ', '/d', 'localhost;127.*;192.168.*;<local>', '/f']);
    await run('reg.exe', ['add', WIN_PROXY_KEY, '/v', 'ProxyEnable', '/t', 'REG_DWORD', '/d', '1', '/f']);
    proxyService = 'windows';
  } else if (proxyService === 'windows') {
    const prev = st.prevWinProxy || {};
    if (prev.server) await run('reg.exe', ['add', WIN_PROXY_KEY, '/v', 'ProxyServer', '/t', 'REG_SZ', '/d', prev.server, '/f']);
    if (prev.override) await run('reg.exe', ['add', WIN_PROXY_KEY, '/v', 'ProxyOverride', '/t', 'REG_SZ', '/d', prev.override, '/f']);
    const en = prev.enable && /0x1|1$/.test(prev.enable) ? '1' : '0';
    await run('reg.exe', ['add', WIN_PROXY_KEY, '/v', 'ProxyEnable', '/t', 'REG_DWORD', '/d', en, '/f']);
    delete st.prevWinProxy; writeSettings(st);
    proxyService = null;
  }
}
async function setSystemProxy(on) {
  if (IS_WIN) return setWindowsProxy(on);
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
    win.webContents.send('vpn:status', { connectedTag, servers, connectedAt });
  }
}

// Живая скорость: clash_api /traffic — поток JSON {up, down} байт/с.
// Суммарный трафик сессии: clash_api /connections отдаёт downloadTotal/
// uploadTotal ядра; считаем дельту от момента подключения.
let trafficReq = null;
let trafficTotalsTimer = null;
let trafficBaseline = null;   // {up, down} totals ядра при подключении
let sessionTraffic = { up: 0, down: 0 };
function fetchClashTotals() {
  return new Promise((resolve) => {
    const req = http.get(
      { host: '127.0.0.1', port: CLASH_PORT, path: '/connections' }, (res) => {
        let body = ''; res.setEncoding('utf8');
        res.on('data', (c) => { body += c; });
        res.on('end', () => {
          try {
            const j = JSON.parse(body);
            resolve({ up: j.uploadTotal || 0, down: j.downloadTotal || 0 });
          } catch { resolve(null); }
        });
      });
    req.setTimeout(3000, () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}
function trafficDelta(baseline, current) {
  if (!current) return null;
  const b = baseline || { up: 0, down: 0 };
  return { up: Math.max(0, current.up - b.up),
           down: Math.max(0, current.down - b.down) };
}
async function pollTrafficTotals() {
  const cur = await fetchClashTotals();
  if (!cur || !connectedTag) return;
  if (!trafficBaseline) trafficBaseline = cur;
  const d = trafficDelta(trafficBaseline, cur);
  if (d) sessionTraffic = d;
}
function startTraffic() {
  stopTraffic();
  sessionTraffic = { up: 0, down: 0 };
  trafficBaseline = null;
  // База totals сразу при подключении, дальше опрос раз в секунду.
  pollTrafficTotals();
  trafficTotalsTimer = setInterval(pollTrafficTotals, 1000);
  const req = http.get(
    { host: '127.0.0.1', port: CLASH_PORT, path: '/traffic' }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i); buf = buf.slice(i + 1);
          try {
            const t = JSON.parse(line);
            if (win && !win.isDestroyed() && connectedTag) {
              win.webContents.send('vpn:traffic',
                { up: t.up || 0, down: t.down || 0,
                  totalUp: sessionTraffic.up, totalDown: sessionTraffic.down });
            }
          } catch {}
        }
      });
    });
  req.on('error', () => {});
  trafficReq = req;
}
function stopTraffic() {
  if (trafficReq) { try { trafficReq.destroy(); } catch {} trafficReq = null; }
  if (trafficTotalsTimer) { clearInterval(trafficTotalsTimer); trafficTotalsTimer = null; }
}

function xrayPath() {
  const candidates = [
    path.join(process.resourcesPath || '', 'core', IS_WIN ? 'xray.exe' : 'xray'),
    path.join(__dirname, 'core', IS_WIN ? 'xray.exe' : 'xray'),
    path.join(__dirname, 'windows', 'core', 'xray.exe'),
  ];
  return candidates.find((p) => fs.existsSync(p)) || candidates[0];
}

// Конфиг xray для CDN-профиля: socks-inbound на XRAY_PORT, outbound'ы
// из подписки. Новый xray убрал settings.vnext — конвертируем в flat.
function buildXrayConfig(tag) {
  const outs = JSON.parse(JSON.stringify(xrayProfiles[tag] || []));
  for (const o of outs) {
    const st = o.settings || {};
    if (Array.isArray(st.vnext)) {
      const v = st.vnext[0], u = v.users[0];
      o.settings = { address: v.address, port: v.port, id: u.id,
                     encryption: u.encryption || 'none', flow: u.flow || '' };
    }
  }
  return {
    log: { loglevel: 'warning' },
    inbounds: [{ tag: 'socks-in', protocol: 'socks', listen: '127.0.0.1',
                 port: XRAY_PORT, settings: { udp: true } }],
    outbounds: outs,
  };
}

async function waitPort(port, tries = 50) {
  for (let i = 0; i < tries; i++) {
    const open = await new Promise((resolve) => {
      const sock = net.connect(port, '127.0.0.1');
      sock.once('connect', () => { sock.destroy(); resolve(true); });
      sock.once('error', () => resolve(false));
    });
    if (open) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

async function startXray(tag) {
  const bin = xrayPath();
  if (!fs.existsSync(bin)) throw new Error('Ядро xray не найдено в приложении');
  try { fs.chmodSync(bin, 0o755); } catch {}
  const cfgFile = path.join(userDir(), 'xray.json');
  fs.mkdirSync(userDir(), { recursive: true });
  fs.writeFileSync(cfgFile, JSON.stringify(buildXrayConfig(tag), null, 2),
                   { mode: 0o600 });
  xrayCore = spawn(bin, ['run', '-c', cfgFile],
                   { cwd: userDir(), stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  xrayCore.stdout.on('data', (d) => { log += d; });
  xrayCore.stderr.on('data', (d) => { log += d; });
  const exited = new Promise((r) => xrayCore.once('exit', (c) => r(c)));
  const ready = waitPort(XRAY_PORT).then((ok) => ok ? 'ready' : 'timeout');
  const result = await Promise.race([exited, ready]);
  if (result !== 'ready') {
    try { xrayCore.kill('SIGKILL'); } catch {}
    xrayCore = null;
    const tail = log.replace(/\x1b\[[0-9;]*m/g, '').trim().split('\n').slice(-3).join(' ');
    throw new Error('xray не стартовал. ' + tail);
  }
}

async function stopCore() {
  stopTraffic();
  connectedAt = null;
  await setSystemProxy(false);
  if (xrayCore) {
    const p = xrayCore; xrayCore = null;
    p.kill('SIGTERM');
    setTimeout(() => { try { p.kill('SIGKILL'); } catch {} }, 3000);
  }
  if (core) {
    const p = core; core = null; connectedTag = null;
    p.kill('SIGTERM');
    setTimeout(() => { try { p.kill('SIGKILL'); } catch {} }, 3000);
  } else {
    connectedTag = null;
  }
  sendStatus();
}

// Конфиг ядер нужен для подключения, а главный экран при старте
// показывается из снимка раньше, чем фоновое обновление подписки
// дойдёт до applySubscription. Подключение не должно падать с
// «сначала загрузи подписку»: дожидаемся автообновления сами.
function loadConfigCache() {
  try {
    const c = JSON.parse(fs.readFileSync(path.join(userDir(), 'config-cache.json'), 'utf8'));
    if (c && c.config) {
      config = c.config; xrayProfiles = c.xrayProfiles || {};
      routingInfo = c.routingInfo || null;
      servers = (Array.isArray(c.servers) && c.servers.length)
        ? c.servers : mergeServers(parseServers(config));
      return true;
    }
  } catch {}
  return false;
}
// Подключение НЕ требует доступа к подписке: если конфиг хоть раз
// загружался, страны и Автовыбор живут из кэша на диске, а обновление
// идёт только фоном и его ошибка подключение не блокирует.
function restoreCachedState() {
  if (!config) loadConfigCache();
  const st = readSettings();
  if (!servers.length && Array.isArray(st.serversCache)) {
    servers = st.serversCache;
  }
  if (!account && st.accountCache) account = st.accountCache;
  if (!account && config && (readRefresh() || st.subUrl)) {
    account = { user: {}, subscription: null, offlineCache: true };
  }
  return !!config;
}
function refreshInBackground() {
  if (readRefresh()) { refreshAccountInBackground().catch(() => {}); return; }
  const url = readSettings().subUrl;
  if (url) applySubscription(url).then(() => sendAuth()).catch(() => {});
}
async function ensureConfig() {
  if (config) return;
  if (readRefresh() || readSettings().subUrl) restoreCachedState();
  if (config) {
    // Сеть догонит в фоне, подключение не ждёт подписку вообще.
    refreshInBackground();
    return;
  }
  if (accountRefreshPromise) { try { await accountRefreshPromise; } catch {} }
  if (config) return;
  if (readRefresh()) {
    try { await refreshAccountInBackground(); } catch {}
    if (config) return;
  }
  const url = readSettings().subUrl;
  if (url) { try { await applySubscription(url); } catch {} }
  if (!config) {
    throw new Error('Не удалось загрузить подписку — проверь интернет и попробуй ещё раз');
  }
}

async function startCore(tag) {
  if (!config) await ensureConfig();
  await stopCore();
  if (xrayProfiles[tag]) await startXray(tag);
  const runCfg = buildRunConfig(config, tag, { ruDirect: prefs().ruDirect });
  const cfgFile = path.join(userDir(), 'sing-box.json');
  fs.mkdirSync(userDir(), { recursive: true });
  fs.writeFileSync(cfgFile, JSON.stringify(runCfg, null, 2), { mode: 0o600 });

  const bin = corePath();
  if (!fs.existsSync(bin)) throw new Error('Ядро sing-box не найдено в приложении');
  try { fs.chmodSync(bin, 0o755); } catch {}

  // Рабочий каталог ядра — userData: ничего не пишем в бандл приложения.
  core = spawn(bin, ['run', '-c', cfgFile],
               { cwd: userDir(), stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  core.stdout.on('data', (d) => { log += d; });
  core.stderr.on('data', (d) => { log += d; });

  const exited = new Promise((resolve) => core.once('exit', (code) => resolve(code)));
  const ready = (async () => {
    for (let i = 0; i < 50; i++) {
      const open = await new Promise((resolve) => {
        const sock = net.connect(PROXY_PORT, '127.0.0.1');
        sock.once('connect', () => { sock.destroy(); resolve(true); });
        sock.once('error', () => resolve(false));
      });
      if (open) return 'ready';
      await new Promise((r) => setTimeout(r, 200));
    }
    return 'timeout';
  })();
  const result = await Promise.race([exited, ready]);
  if (result !== 'ready') {
    try { core.kill('SIGKILL'); } catch {}
    core = null;
    if (xrayCore) { try { xrayCore.kill('SIGKILL'); } catch {} xrayCore = null; }
    const tail = log.replace(/\x1b\[[0-9;]*m/g, '')
      .trim().split('\n').slice(-3).join(' ');
    throw new Error('sing-box не стартовал. ' + tail);
  }
  core.once('exit', async () => {
    if (connectedTag) { connectedTag = null; connectedAt = null; core = null; await stopCore(); sendStatus(); }
  });
  connectedTag = tag;
  connectedAt = Date.now();
  await setSystemProxy(true);
  startTraffic();
  sendStatus();
  return { connectedTag, connectedAt };
}


// ---------- аккаунт Drebol (та же авторизация, что в кабинете) ----------
const CAB = 'https://cab.drebol.tech';
let accessToken = null;   // только в памяти
let account = null;       // {user, subscription}
let authPoll = null;      // {pollId, timer, started, busy}

const sessionFile = () => path.join(userDir(), 'session.bin');

function saveRefresh(token) {
  fs.mkdirSync(userDir(), { recursive: true });
  // safeStorage на macOS шифрует через Keychain; plain-токен на диск не пишем.
  const data = safeStorage.isEncryptionAvailable()
    ? safeStorage.encryptString(token)
    : Buffer.from(token, 'utf8');
  fs.writeFileSync(sessionFile(), data, { mode: 0o600 });
}
function readRefresh() {
  try {
    const data = fs.readFileSync(sessionFile());
    return safeStorage.isEncryptionAvailable()
      ? safeStorage.decryptString(data)
      : data.toString('utf8');
  } catch { return null; }
}
function clearSession() {
  accessToken = null; account = null;
  config = null; servers = []; xrayProfiles = {}; routingInfo = null;
  try { fs.unlinkSync(sessionFile()); } catch {}
  try { fs.unlinkSync(path.join(userDir(), 'config-cache.json')); } catch {}
  try {
    const st = readSettings();
    delete st.accountCache; delete st.serversCache; delete st.subUrl;
    writeSettings(st);
  } catch {}
}

async function cabRequest(method, apiPath, body, token) {
  try {
    return await cabRequestOnce(CAB, method, apiPath, body, token);
  } catch (e) {
    return cabRequestOnce(MIRROR + '/mirror-cab', method, apiPath, body, token);
  }
}
function cabRequestOnce(base, method, apiPath, body, token) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = https.request(base + apiPath, {
      method, timeout: 8000,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
        ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
      },
    }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(data); } catch {}
        resolve({ status: res.statusCode, data: parsed });
      });
    });
    req.on('timeout', () => req.destroy(new Error('Тайм-аут кабинета')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

// Сессия живёт бесконечно: refresh-токен без срока, access обновляется
// прозрачно. Чистим сессию ТОЛЬКО при явном отказе сервера (401/403 —
// устройство удалено/сессия отозвана). Сетевой сбой или 5xx сессию
// не убивают — раньше любой сбой выкидывал на экран входа.
let sessionRevoked = false;
// Вход слетает только при явном отзыве сессии сервером, подтверждённом
// повторным запросом. Один транзиентный 401/403 (моргнула панель, список
// устройств, бот) сессию не стирает.
function sessionClearDecision(statuses) {
  return statuses.length >= 2 &&
    statuses.every((st) => st === 401 || st === 403);
}
async function refreshSession() {
  const refresh = readRefresh();
  if (!refresh) return false;
  const statuses = [];
  let r = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      r = await cabRequest('POST', '/api/cabinet/auth/refresh',
                           { refresh_token: refresh, hwid: hwid() });
    } catch { return false; }  // нет сети — сессия на месте
    statuses.push(r.status);
    if (r.status !== 401 && r.status !== 403) break;
    if (attempt === 0) await new Promise((res) => setTimeout(res, 1500));
  }
  if (sessionClearDecision(statuses)) {
    sessionRevoked = true; clearSession(); return false;
  }
  if (r.status === 401 || r.status === 403) return false;
  if (r.status !== 200 || !r.data?.access_token) return false;
  accessToken = r.data.access_token;
  if (r.data.refresh_token) saveRefresh(r.data.refresh_token);
  return true;
}

async function cabAuthed(apiPath) {
  if (!accessToken && !(await refreshSession())) return null;
  let r = await cabRequest('GET', apiPath, null, accessToken);
  if (r.status === 401 && await refreshSession()) {
    r = await cabRequest('GET', apiPath, null, accessToken);
  }
  return r.status === 200 ? r.data : null;
}

async function loadAccount() {
  // me и subscription параллельно после одного refresh: раньше цепочка
  // refresh -> me -> subscription -> подписка SFA -> подписка Happ
  // платила пять RTT подряд (те самые ~10 секунд на слабом канале).
  if (!accessToken && !(await refreshSession())) {
    if (sessionRevoked) { clearSession(); return null; }
    const cache = readSettings().accountCache;
    if (cache && readRefresh()) {
      account = cache;
      restoreCachedState();
      const url = readSettings().subUrl;
      if (url && !config) { try { await applySubscription(url); } catch {} }
      return account;
    }
    return null;
  }
  const [me, subResp] = await Promise.all([
    cabRequest('GET', '/api/cabinet/auth/me', null, accessToken),
    cabRequest('GET', '/api/cabinet/subscription', null, accessToken),
  ]);
  if (me.status === 401 || subResp.status === 401) {
    if (await refreshSession()) return loadAccount();
    if (sessionRevoked) { clearSession(); return null; }
  }
  if (me.status !== 200 || !me.data) {
    if (sessionRevoked) { clearSession(); return null; }
    const cache = readSettings().accountCache;
    if (cache && readRefresh()) {
      account = cache;
      restoreCachedState();
      const url = readSettings().subUrl;
      if (url && !config) { try { await applySubscription(url); } catch {} }
      return account;
    }
    return null;
  }
  const sub = subResp.status === 200 ? (subResp.data?.subscription || null) : null;
  account = { user: me.data, subscription: sub };
  if (sub?.subscription_url) {
    const st = readSettings(); st.subUrl = sub.subscription_url; writeSettings(st);
    try { await applySubscription(sub.subscription_url); }
    catch { restoreCachedState(); /* подписка недоступна — живём на кэше */ }
  }
  // Снимок аккаунта без токенов: следующий старт — сразу главный экран.
  const st = readSettings(); st.accountCache = account; writeSettings(st);
  return account;
}

// Фоновое обновление аккаунта/подписки после мгновенного старта из кэша.
let accountRefreshPromise = null;
function refreshAccountInBackground() {
  if (accountRefreshPromise) return accountRefreshPromise;
  accountRefreshPromise = (async () => {
    try {
      const fresh = await loadAccount();
      if (fresh) sendAuth();
      else if (sessionRevoked) sendAuth({ sessionRevoked: true });
    } catch { /* сеть моргнула — остаёмся на кэше */ }
    finally { accountRefreshPromise = null; }
  })();
  return accountRefreshPromise;
}

function sendAuth(extra) {
  if (win && !win.isDestroyed()) {
    win.webContents.send('auth:changed',
      { account, servers, connectedTag, connectedAt, ...(extra || {}) });
  }
}

async function finishLogin(tokens) {
  sessionRevoked = false;
  accessToken = tokens.access_token;
  saveRefresh(tokens.refresh_token);
  await loadAccount();
  sendAuth();
  return { account, servers };
}

onIpc('auth:state', async () => {
  // Мгновенный старт: сохранённая сессия = сразу главный экран из
  // локального снимка, сеть обновляет данные в фоне. Меню входа при
  // живом токене не показываем вообще.
  if (account) return { account, servers, connectedTag, connectedAt };
  const hasSession = !!readRefresh();
  if (!hasSession && !readSettings().subUrl) {
    return { account: null, servers: [], connectedTag, connectedAt, hasSession: false };
  }
  // Конфиг уже загружался хоть раз — сразу главный экран и подключение
  // из кэша, без ожидания cab/sub. Обновление только фоном.
  if (restoreCachedState()) {
    refreshInBackground();
    return { account, servers, connectedTag, connectedAt, hasSession: true };
  }
  const cache = readSettings().accountCache;
  if (cache) {
    account = cache;
    if (!servers.length) servers = readSettings().serversCache || [];
    refreshInBackground();
    return { account, servers, connectedTag, connectedAt, hasSession: true };
  }
  // Токен есть, снимка ещё нет (первый старт после входа старой версией):
  // экран загрузки, не welcome; фоновая загрузка пришлёт auth:changed.
  refreshAccountInBackground();
  return { account: null, servers: [], connectedTag, connectedAt, hasSession: true, loading: true };
});

// Один тик опроса входа. Вызывается по таймеру каждые 2 секунды и сразу
// вне очереди, когда браузер вернул пользователя в приложение через
// drebol://auth/done (open-url) — тогда вход завершается мгновенно,
// а таймер остаётся запасным путём, если возврат не сработал.
async function authPollTick() {
  const poll = authPoll;
  if (!poll || poll.busy) return;
  poll.busy = true;
  try {
    if (Date.now() - poll.started > 10 * 60 * 1000) {
      if (authPoll === poll) { clearInterval(poll.timer); authPoll = null; }
      sendAuth({ authError: 'Время входа истекло, попробуй ещё раз' });
      return;
    }
    const p = await cabRequest('POST', '/api/cabinet/auth/desktop/poll',
                               { poll_id: poll.pollId });
    if (authPoll !== poll) return;  // вход отменили/перезапустили
    if (p.data?.status === 'done') {
      clearInterval(poll.timer); authPoll = null;
      await finishLogin(p.data);
    } else if (p.status === 404) {
      clearInterval(poll.timer); authPoll = null;
      sendAuth({ authError: 'Сессия входа истекла, попробуй ещё раз' });
    }
  } catch { /* сеть моргнула — следующий тик */ }
  finally { poll.busy = false; }
}

onIpc('auth:start', async (_e, method) => {
  // platform:'mac' — кабинет после входа вернёт браузер в приложение
  // через drebol://auth/done, как на Android.
  const r = await cabRequest('POST', '/api/cabinet/auth/desktop/start',
                             { hwid: hwid(), platform: PLATFORM });
  if (r.status !== 200 || !r.data?.poll_id) {
    throw new Error('Кабинет недоступен, попробуй ещё раз');
  }
  const { poll_id, login_url } = r.data;
  if (authPoll) clearInterval(authPoll.timer);
  authPoll = { pollId: poll_id, started: Date.now(), busy: false,
               timer: setInterval(authPollTick, 2000) };
  await shell.openExternal(login_url + '&method=' + encodeURIComponent(method || ''));
  return { waiting: true };
});

onIpc('auth:cancel', async () => {
  if (authPoll) { clearInterval(authPoll.timer); authPoll = null; }
  return { ok: true };
});

onIpc('auth:logout', async () => {
  await stopCore();
  const refresh = readRefresh();
  try {
    await cabRequest('POST', '/api/cabinet/auth/logout',
                     { refresh_token: refresh }, accessToken);
  } catch {}
  clearSession();
  config = null; servers = [];
  const st = readSettings(); delete st.accountCache; delete st.serversCache; delete st.subUrl; writeSettings(st);
  sendAuth();
  return { ok: true };
});

onIpc('link:open', async (_e, name) => {
  const links = {
    bot: 'https://t.me/drebolvpn_bot',
    support: 'https://t.me/drebolvpn_supbot',
    cabinet: 'https://cab.drebol.tech',
    site: 'https://drebol.tech',
  };
  if (links[name]) await shell.openExternal(links[name]);
  return { ok: true };
});

onIpc('sub:saved', () => readSettings().subUrl || '');
onIpc('sub:load', async (_e, url) => {
  const clean = String(url || '').trim();
  if (!/^https:\/\/(sub|key)\.drbl\.tech\//.test(clean)) {
    throw new Error('Нужна ссылка подписки Drebol: https://sub.drbl.tech/…');
  }
  await applySubscription(clean);
  if (!servers.length) throw new Error('В подписке нет серверов');
  const s = readSettings(); s.subUrl = clean; writeSettings(s);
  sendStatus();
  return { servers };
});
async function refreshSubscription() {
  if (account && readRefresh()) {
    const fresh = await loadAccount();
    if (!fresh && !config) throw new Error('Сессия завершена — войди заново');
  } else {
    const url = readSettings().subUrl;
    if (!url) throw new Error('Нет подписки для обновления');
    await applySubscription(url);
  }
  if (!servers.length) throw new Error('В подписке нет серверов');
  // Обновление не трогает живое подключение: новый конфиг применится
  // при следующем подключении, ошибка обновления его не разрывает.
  return { account, servers, connectedTag, connectedAt };
}
onIpc('sub:refresh', async () => refreshSubscription());

// Пинг: время TCP-подключения до хоста:порта сервера из конфига
// (для Hysteria2/UDP — TCP до 443 того же хоста: меряется задержка
// до сервера, а не внутри туннеля). Лимит 5 секунд на сервер.
function tcpPing(host, port) {
  return new Promise((resolve) => {
    const started = Date.now();
    const sock = net.connect({ host, port });
    const done = (ms) => { try { sock.destroy(); } catch {} resolve(ms); };
    sock.setTimeout(5000);
    sock.once('connect', () => done(Date.now() - started));
    sock.once('timeout', () => done(null));
    sock.once('error', () => done(null));
  });
}
onIpc('vpn:ping', async () => {
  const results = {};
  await Promise.all(servers.map(async (s) => {
    if (s.tag.includes('Автовыбор')) {
      const members = servers.filter((x) => x.host && !x.tag.includes('Автовыбор'));
      const times = await Promise.all(members.map((m) =>
        tcpPing(m.host, m.type === 'hysteria2' ? 443 : (m.port || 443))));
      const ok = times.filter((t) => t != null);
      results[s.tag] = ok.length ? Math.min(...ok) : null;
    } else if (s.host) {
      results[s.tag] = await tcpPing(s.host,
        s.type === 'hysteria2' ? 443 : (s.port || 443));
    } else {
      results[s.tag] = null;
    }
  }));
  return results;
});

onIpc('vpn:connect', async (_e, tag) => startCore(tag));
onIpc('vpn:disconnect', async () => { await stopCore(); return { connectedTag, connectedAt }; });
onIpc('vpn:state', () => ({ connectedTag, servers, connectedAt }));

// ---------- настройки и обновление приложения ----------
const UPDATE_MANIFEST = 'https://app.drebol.tech/version.json';
function appVersion() {
  try { return app.getVersion(); }
  catch { return require('./package.json').version; }
}
function cmpVersion(a, b) {
  const pa = String(a).split('.').map(Number), pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  return 0;
}
function fetchJson(url) {
  return new Promise((resolve, reject) => {
    https.get(url, { timeout: 15000, headers: { 'User-Agent': `Drebol VPN ${OS_NAME}` } },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume(); return resolve(fetchJson(res.headers.location));
        }
        let body = ''; res.setEncoding('utf8');
        res.on('data', (c) => { body += c; });
        res.on('end', () => {
          if (res.statusCode !== 200) return reject(new Error('Сервер обновлений ответил ' + res.statusCode));
          try { resolve(JSON.parse(body)); }
          catch { reject(new Error('Манифест обновлений битый')); }
        });
      }).on('error', reject);
  });
}
async function checkUpdate() {
  const m = await fetchJson(UPDATE_MANIFEST);
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  const current = appVersion();
  if (IS_WIN) {
    const w = m.windows || {};
    return { current, latest: w.version || null, arch,
      available: !!w.version && cmpVersion(w.version, current) > 0,
      url: w.url || null, size: w.size || null, notes: w.notes || '' };
  }
  const rel = m[arch] || {};
  return {
    current, latest: m.version || null, arch,
    available: !!m.version && cmpVersion(m.version, current) > 0,
    url: rel.url || null, size: rel.size || null, notes: m.notes || '',
  };
}
function downloadFile(url, dest) {
  return new Promise((resolve, reject) => {
    https.get(url, { timeout: 60000, headers: { 'User-Agent': `Drebol VPN ${OS_NAME}` } },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume(); return resolve(downloadFile(res.headers.location, dest));
        }
        if (res.statusCode !== 200) {
          res.resume(); return reject(new Error('Скачивание не удалось: ' + res.statusCode));
        }
        const out = fs.createWriteStream(dest);
        res.pipe(out);
        out.on('finish', () => out.close(() => resolve(dest)));
        out.on('error', reject);
      }).on('error', reject);
  });
}

{
  onIpc('settings:get', () => ({
    ...prefs(), version: appVersion(), arch: process.arch, platform: PLATFORM,
  }));
  onIpc('settings:set', async (_e, key, value) => {
    if (!['ruDirect', 'autoLaunch', 'autoUpdateCheck'].includes(key)) {
      throw new Error('Неизвестная настройка');
    }
    const p = setPref(key, !!value);
    if (key === 'autoLaunch' && app.isPackaged) {
      app.setLoginItemSettings({ openAtLogin: !!value });
    }
    // Роутинг поменяли на живом подключении — переподключаемся с новым.
    if (key === 'ruDirect' && connectedTag) await startCore(connectedTag);
    return { ...p, version: appVersion(), arch: process.arch, platform: PLATFORM, connectedTag, connectedAt };
  });
  onIpc('update:check', async () => checkUpdate());
  onIpc('update:download', async () => {
    const u = await checkUpdate();
    if (!u.available || !u.url) throw new Error('Новой версии нет');
    const name = path.basename(new URL(u.url).pathname);
    const dest = path.join(app.getPath('downloads'), name);
    await downloadFile(u.url, dest);
    await shell.openPath(dest);  // Mac: окно dmg; Windows: установщик exe
    return { downloaded: dest, version: u.latest };
  });
}

function createWindow() {
  win = new BrowserWindow({
    width: 420, height: 700, resizable: true,
    minWidth: 360, minHeight: 560, maxWidth: 760, maxHeight: 1080,
    title: 'Drebol VPN',
    show: false,
    backgroundColor: '#1a1a1a',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  // Показываем окно, когда первый кадр готов: без вспышки пустого окна.
  win.once('ready-to-show', () => win.show());
  // Крестик не закрывает программу, а прячет окно в фон: VPN не рвётся,
  // приложение живёт в Dock. Полный выход — Cmd+Q / меню приложения.
  win.on('close', (e) => {
    if (!isQuitting) {
      e.preventDefault();
      win.hide();
    }
  });
}

function showWindow() {
  if (!win || win.isDestroyed()) createWindow();
  else { win.show(); win.focus(); }
  // Вернулись в приложение из фона — подписку автообновить, если она
  // ещё не подгрузилась или давно не обновлялась.
  if (readRefresh() && (!config || Date.now() - lastSubRefreshAt > 60000)) {
    refreshAccountInBackground();
  }
}

if (app) {
  // Возврат из браузера после входа: кабинет редиректит на
  // drebol://auth/done, macOS отдаёт ссылку сюда (протокол заявлен в
  // Info.plist CFBundleURLTypes и регистрируется здесь). Показываем
  // окно и сразу забираем сессию, не дожидаясь 2-секундного тика.
  try { app.setAsDefaultProtocolClient('drebol'); } catch {}
  let pendingAuthReturn = false;
  app.on('open-url', (event, url) => {
    event.preventDefault();
    if (!String(url || '').startsWith('drebol://')) return;
    if (win && !win.isDestroyed()) showWindow();
    else pendingAuthReturn = true;  // холодный старт: окно ещё не создано
    authPollTick();
  });
  if (!app.requestSingleInstanceLock()) app.quit();
  else {
    app.on('second-instance', (_e, argv) => {
      showWindow();
      if ((argv || []).some((a) => String(a).startsWith('drebol://'))) {
        authPollTick();
      }
    });
    // Клик по иконке в Dock возвращает спрятанное окно.
    app.on('activate', () => showWindow());
    app.whenReady().then(async () => {
      // Меню приложения с выходом (Cmd+Q): крестик теперь прячет в фон,
      // поэтому явный выход должен быть на месте.
      if (IS_WIN && Tray && nativeImage) {
        try {
          const iconPath = [path.join(process.resourcesPath || '', 'icon.png'),
            path.join(__dirname, 'renderer', 'pillow.png')].find((x) => fs.existsSync(x));
          const img = nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 });
          tray = new Tray(img);
          tray.setToolTip('Drebol VPN');
          tray.setContextMenu(Menu.buildFromTemplate([
            { label: 'Открыть Drebol VPN', click: () => showWindow() },
            { type: 'separator' },
            { label: 'Завершить Drebol VPN', click: () => { isQuitting = true; app.quit(); } },
          ]));
          tray.on('click', () => showWindow());
          tray.on('double-click', () => showWindow());
        } catch {}
      }
      if (Menu && IS_WIN) Menu.setApplicationMenu(null);
      if (Menu && process.platform === 'darwin') {
        Menu.setApplicationMenu(Menu.buildFromTemplate([
          { label: 'Drebol VPN', submenu: [
            { role: 'about', label: 'О Drebol VPN' },
            { type: 'separator' },
            { role: 'hide', label: 'Скрыть Drebol VPN' },
            { role: 'quit', label: 'Завершить Drebol VPN' },
          ] },
          { label: 'Правка', submenu: [
            { role: 'undo', label: 'Отменить' }, { role: 'redo', label: 'Повторить' },
            { type: 'separator' },
            { role: 'cut', label: 'Вырезать' }, { role: 'copy', label: 'Копировать' },
            { role: 'paste', label: 'Вставить' }, { role: 'selectAll', label: 'Выбрать всё' },
          ] },
        ]));
      }
      createWindow();
      if (pendingAuthReturn) { pendingAuthReturn = false; showWindow(); }
      // Сразу при запуске автообновляем подписку сохранённой сессии,
      // не дожидаясь запроса интерфейса.
      if (readRefresh()) refreshAccountInBackground();
      // Автозапуск: синхронизируем login item с настройкой.
      if (app.isPackaged) {
        try { app.setLoginItemSettings({ openAtLogin: prefs().autoLaunch }); } catch {}
      }
      // Автопроверка обновлений при запуске (если включена в настройках).
      if (prefs().autoUpdateCheck) {
        // Не конкурируем со стартом за сеть/CPU — проверка через 6 секунд.
        setTimeout(async () => {
          try {
            const u = await checkUpdate();
            if (u.available && win && !win.isDestroyed()) {
              win.webContents.send('update:available', u);
            }
          } catch { /* нет сети — молча */ }
        }, 6000);
      }
    });
  }
  app.on('window-all-closed', async () => {
    // Окно спрятано крестиком — приложение и VPN живут в фоне/трее.
    if (!isQuitting) return;
    await stopCore(); app.quit();
  });
  let quitting = false;
  app.on('before-quit', async (e) => {
    isQuitting = true;
    if (!quitting && (core || proxyService)) {
      e.preventDefault(); quitting = true;
      await stopCore(); app.quit();
    }
  });
}

// Экспорт для юнит-тестов в node (в Electron не используется).
if (typeof module !== 'undefined') {
  module.exports = { buildRunConfig, buildXrayConfig, cmpVersion, prefs, trafficDelta, sessionClearDecision, ensureConfig, restoreCachedState };
}
