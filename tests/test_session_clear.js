// Вход слетает только при подтверждённом отзыве сессии: один
// транзиентный 401/403 при refresh сессию не стирает.
const assert = require('assert');
const { sessionClearDecision } = require('../main.js');

assert.strictEqual(sessionClearDecision([401]), false);
assert.strictEqual(sessionClearDecision([403]), false);
assert.strictEqual(sessionClearDecision([401, 200]), false);
assert.strictEqual(sessionClearDecision([502, 401]), false);
assert.strictEqual(sessionClearDecision([401, 401]), true);
assert.strictEqual(sessionClearDecision([403, 401]), true);
assert.strictEqual(sessionClearDecision([200]), false);
assert.strictEqual(sessionClearDecision([]), false);
console.log('test_session_clear: OK');
