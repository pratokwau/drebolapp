// Подключение не требует доступа к подписке: конфиг хоть раз
// загружался — старт и страны из кэша на диске, обновление только
// фоном, его ошибка живой конфиг не стирает и не блокирует.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'drebol-offline-'));
fs.writeFileSync(path.join(userData, 'settings.json'),
  JSON.stringify({ subUrl: 'https://sub.drbl.tech/test-token' }));
// Снимка аккаунта нет специально: раньше это был экран загрузки.
fs.writeFileSync(path.join(userData, 'config-cache.json'), JSON.stringify({
  config: { outbounds: [
    { type: 'urltest', tag: 'Автовыбор', outbounds: ['Германия-1'] },
    { type: 'vless', tag: 'Германия-1', server: 'de.example', server_port: 443 },
    { type: 'direct', tag: 'direct' },
  ] },
  xrayProfiles: { 'Германия-2': [{ protocol: 'vless' }] },
  routingInfo: null,
  servers: [
    { tag: 'Автовыбор', type: 'авто', host: null, port: null },
    { tag: 'Германия-1', type: 'vless', host: 'de.example', port: 443 },
    { tag: 'Германия-2', type: 'cdn', host: 'cdn.example', port: 443 },
  ],
  savedAt: Date.now(),
}));

// Сеть подписки/кабинета недоступна: любой https сразу ошибка.
let httpsCalls = 0;
const https = require('https');
https.get = () => { httpsCalls++; throw new Error('offline'); };
https.request = () => { httpsCalls++; throw new Error('offline'); };

const handlers = new Map();
const electronMock = {
  app: {
    requestSingleInstanceLock: () => false,
    quit: () => {},
    on: () => {},
    setAsDefaultProtocolClient: () => true,
    whenReady: () => new Promise(() => {}),
    getPath: () => userData,
    getVersion: () => '0.3.5',
    isPackaged: false,
    setLoginItemSettings: () => {},
  },
  BrowserWindow: class {},
  ipcMain: { handle: (ch, fn) => handlers.set(ch, fn), on: () => {} },
  shell: { openExternal: async () => {}, openPath: async () => '' },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (s) => Buffer.from(s),
    decryptString: (b) => b.toString(),
  },
};
const origLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'electron') return electronMock;
  return origLoad.call(this, request, ...rest);
};
delete require.cache[require.resolve('../main.js')];
const main = require('../main.js');
Module._load = origLoad;

(async () => {
  const state = await handlers.get('auth:state')({});
  assert.strictEqual(state.mode, 'manual', 'ручная подписка из кэша — главный экран без фейкового аккаунта');
  assert.strictEqual(state.account, null);
  assert.deepStrictEqual(state.servers.map((s) => s.tag),
    ['Автовыбор', 'Германия-1', 'Германия-2']);
  await main.ensureConfig();  // не ждёт сеть и не падает офлайн
  await assert.rejects(handlers.get('sub:refresh')({}));
  const after = handlers.get('vpn:state')({});
  assert.deepStrictEqual(after.servers.map((s) => s.tag),
    ['Автовыбор', 'Германия-1', 'Германия-2'],
    'ошибка обновления не стёрла конфиг');
  console.log('test_offline_connect: OK, https-вызовов фоном:', httpsCalls);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
