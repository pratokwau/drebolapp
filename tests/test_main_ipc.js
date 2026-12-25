// Регрессия 0.2.3: onIpc вызывала сама себя вместо ipcMain.handle —
// RangeError: Maximum call stack size exceeded при запуске.
// Тест подменяет electron моком, грузит main.js и проверяет, что все
// каналы зарегистрированы через ipcMain.handle и обработчик отвечает.
const assert = require('assert');
const Module = require('module');

const handlers = new Map();
const appHandlers = new Map();
const protocolClients = [];
const electronMock = {
  app: {
    requestSingleInstanceLock: () => false,
    quit: () => {},
    on: (event, fn) => { appHandlers.set(event, fn); },
    setAsDefaultProtocolClient: (scheme) => { protocolClients.push(scheme); return true; },
    whenReady: () => new Promise(() => {}),
    getPath: () => require('os').tmpdir() + '/drebol-test',
    getVersion: () => '0.2.4',
    isPackaged: false,
    setLoginItemSettings: () => {},
  },
  BrowserWindow: class {},
  ipcMain: {
    handle: (channel, fn) => {
      assert.strictEqual(typeof fn, 'function', channel);
      assert.ok(!handlers.has(channel), 'дубль канала ' + channel);
      handlers.set(channel, fn);
    },
    on: () => { throw new Error('ipcMain.on вместо handle'); },
  },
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
require('../main.js');
Module._load = origLoad;

const expected = [
  'auth:state', 'auth:start', 'auth:cancel', 'auth:logout', 'link:open',
  'sub:saved', 'sub:load', 'sub:refresh', 'vpn:ping', 'vpn:connect',
  'vpn:disconnect', 'vpn:state', 'settings:get', 'settings:set',
  'update:check', 'update:download',
];
for (const ch of expected) assert.ok(handlers.has(ch), 'нет канала ' + ch);

// 0.3.3: возврат из браузера после входа — протокол drebol и open-url.
assert.deepStrictEqual(protocolClients, ['drebol']);
assert.strictEqual(typeof appHandlers.get('open-url'), 'function');
let prevented = false;
appHandlers.get('open-url')({ preventDefault: () => { prevented = true; } },
  'drebol://auth/done');
assert.ok(prevented);

(async () => {
  const state = await handlers.get('vpn:state')({});
  assert.ok('connectedTag' in state && Array.isArray(state.servers));
  const settings = handlers.get('settings:get')({});
  assert.strictEqual(settings.version, '0.2.4');
  console.log('test_main_ipc: OK, каналов:', handlers.size);
})().catch((e) => { console.error(e); process.exit(1); });
