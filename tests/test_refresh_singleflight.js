// Параллельные refreshSession = один сетевой /refresh; 401-гонка
// сессию не стирает (single-flight + повтор только свежим токеном).
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const { EventEmitter } = require('events');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'drebol-refresh-'));
fs.writeFileSync(path.join(userData, 'session.bin'), 'refresh-token-1');
fs.writeFileSync(path.join(userData, 'settings.json'), JSON.stringify({}));

let refreshCalls = 0;
const https = require('https');
https.request = (url, opts, cb) => {
  const req = new EventEmitter();
  req.write = () => {};
  req.destroy = (e) => req.emit('error', e);
  req.end = () => {
    refreshCalls++;
    setTimeout(() => {
      const res = new EventEmitter();
      res.statusCode = 200;
      res.setEncoding = () => {};
      cb(res);
      res.emit('data', JSON.stringify({
        access_token: 'access-1', refresh_token: 'refresh-token-1',
      }));
      res.emit('end');
    }, 30);
  };
  return req;
};
https.get = () => { throw new Error('no get in this test'); };

const electronMock = {
  app: {
    requestSingleInstanceLock: () => false,
    quit: () => {}, on: () => {},
    setAsDefaultProtocolClient: () => true,
    whenReady: () => new Promise(() => {}),
    getPath: () => userData,
    getVersion: () => '0.3.6', isPackaged: false,
    setLoginItemSettings: () => {},
  },
  BrowserWindow: class {},
  ipcMain: { handle: () => {}, on: () => {} },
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
  const results = await Promise.all([
    main.refreshSession(), main.refreshSession(), main.refreshSession(),
    main.refreshSession(), main.refreshSession(),
  ]);
  assert.deepStrictEqual(results, [true, true, true, true, true]);
  assert.strictEqual(refreshCalls, 1,
    'параллельные refresh должны сливаться в один запрос, было: ' + refreshCalls);
  // Следующий (последовательный) refresh — новый запрос, это нормально.
  assert.strictEqual(await main.refreshSession(), true);
  assert.strictEqual(refreshCalls, 2);
  console.log('test_refresh_singleflight: OK, сетевых refresh:', refreshCalls);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
