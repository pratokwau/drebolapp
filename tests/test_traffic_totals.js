// Суммарный трафик сессии: дельта totals ядра от момента подключения.
const assert = require('assert');
const { trafficDelta } = require('../main.js');

assert.deepStrictEqual(
  trafficDelta({ up: 100, down: 1000 }, { up: 350, down: 5000 }),
  { up: 250, down: 4000 });
assert.deepStrictEqual(
  trafficDelta(null, { up: 10, down: 20 }), { up: 10, down: 20 });
// Ядро перезапустилось и totals сбросились — не уходим в минус.
assert.deepStrictEqual(
  trafficDelta({ up: 100, down: 1000 }, { up: 5, down: 50 }),
  { up: 0, down: 0 });
assert.strictEqual(trafficDelta({ up: 0, down: 0 }, null), null);
console.log('test_traffic_totals: OK');
