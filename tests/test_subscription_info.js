// Заголовки подписки DrePanel, stub-детект, извлечение key-ссылки.
const assert = require('assert');
const { parseSubscriptionHeaders, stubReason, extractSubUrl } = require('../main.js');

const title = 'base64:' + Buffer.from('Drebol VPN').toString('base64');
const info = parseSubscriptionHeaders({
  'subscription-userinfo': 'upload=0; download=1073741824; total=0; expire=1893456000',
  'profile-title': title,
  'content-disposition': 'attachment; filename=maxim',
  'x-hwid-active': 'true',
});
assert.strictEqual(info.download, 1073741824);
assert.strictEqual(info.total, 0);
assert.strictEqual(info.expire, 1893456000);
assert.strictEqual(info.title, 'Drebol VPN');
assert.strictEqual(info.username, 'maxim');

const hwid = parseSubscriptionHeaders({
  'x-hwid-max-devices-reached': 'true',
  announce: 'base64:' + Buffer.from('Лимит устройств').toString('base64'),
});
assert.strictEqual(hwid.hwidLimit, true);
assert.strictEqual(hwid.announce, 'Лимит устройств');
assert.strictEqual(stubReason(hwid, { outbounds: [] }), 'hwid');

const stubCfg = { outbounds: [
  { type: 'vless', tag: '🚫 Срок истёк', server: '0.0.0.0', server_port: 1 },
  { type: 'direct', tag: 'direct' },
] };
assert.strictEqual(
  stubReason({ expire: 1000000000 }, stubCfg), 'expired');
assert.strictEqual(
  stubReason({ expire: 1893456000, total: 100, download: 100 }, stubCfg), 'traffic');
assert.strictEqual(stubReason({ expire: 1893456000 }, stubCfg), 'disabled');
assert.strictEqual(stubReason(info, { outbounds: [
  { type: 'vless', tag: 'Германия-1', server: 'de.example', server_port: 443 },
] }), null);

assert.strictEqual(extractSubUrl('  https://key.drbl.tech/abc123  '),
  'https://key.drbl.tech/abc123');
assert.strictEqual(extractSubUrl('вот ссылка: https://key.drbl.tech/abc123, держи'),
  'https://key.drbl.tech/abc123');
assert.strictEqual(extractSubUrl('https://sub.drbl.tech/xyz'), 'https://sub.drbl.tech/xyz');
assert.strictEqual(extractSubUrl('https://example.com/abc'), null);
assert.strictEqual(extractSubUrl(''), null);
assert.strictEqual(parseSubscriptionHeaders({}), null);
console.log('test_subscription_info: OK');

// ТГ-имя из x-drebol-name (кириллица base64), paid_ в карточку не идёт.
const named = parseSubscriptionHeaders({
  'profile-title': title,
  'x-drebol-name': 'base64:' + Buffer.from('Максим').toString('base64'),
  'content-disposition': 'attachment; filename=paid_123456789',
});
assert.strictEqual(named.name, 'Максим');
assert.strictEqual(named.title, 'Drebol VPN');
console.log('test_subscription_info name: OK');
