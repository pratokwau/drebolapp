// Ручная key-подписка в обоих рендерерах: инфо-карточка, честные
// ошибки пинга/загрузки, key в placeholder, платформа Android.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const files = [
  path.join(__dirname, '..', 'renderer', 'index.html'),
  path.join(__dirname, '..', 'android', 'app', 'src', 'main', 'assets', 'www', 'index.html'),
];
for (const f of files) {
  const s = fs.readFileSync(f, 'utf8');
  assert.ok(s.includes('placeholder="https://key.drbl.tech/…"'), f + ': placeholder key');
  assert.ok(!s.includes('placeholder="https://sub.drbl.tech'), f + ': нет sub в placeholder');
  assert.ok(s.includes('function subInfoLines()'), f + ': subInfoLines');
  assert.ok(s.includes("mode === 'manual'"), f + ': режим manual');
  assert.ok(s.includes('hide-compact'), f + ': срок подписки');
  assert.ok(s.includes('Трафик без лимита'), f + ': трафик');
  assert.ok(s.includes('Серверов нет — обнови подписку'), f + ': честный пинг без серверов');
  assert.ok(s.includes('Серверы не отвечают'), f + ': честный пинг без ответа');
  assert.ok(!s.includes("setStatus('Пинг проверен', 'ok')"), f + ': нет ложного «Пинг проверен»');
  assert.ok(s.includes('Вставь ссылку подписки'), f + ': пустая ссылка не молчит');
  assert.ok(s.includes('Сессия завершена. VPN ещё подключён'), f + ': живой VPN при отзыве сессии');
}
const android = fs.readFileSync(files[1], 'utf8');
assert.ok(android.includes("settings.platform === 'android'"), 'android: платформа строкой');
assert.ok(!android.includes("' · Android' : ' · Android'"), 'android: нет arch-косяка');
assert.ok(android.includes('не ответило вовремя'), 'android: таймаут моста');
console.log('test_renderer_manual: OK');

// Компактный верх + ТГ-имя + нет paid_ строки в карточке.
for (const f of files) {
  const s = fs.readFileSync(f, 'utf8');
  assert.ok(s.includes('subInfo.name'), f + ': заголовок из ТГ-имени');
  assert.ok(!s.includes('dim[dim.length - 1].textContent = subInfo.username'),
    f + ': paid_ строка убрана');
}
for (const rel of ['renderer/styles.css',
                   'android/app/src/main/assets/www/styles.css']) {
  const css = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
  assert.ok(css.includes('body.compact #sub-info-card'), rel + ': компактная карточка');
  assert.ok(css.includes('body.compact #stats'), rel + ': компактная статистика');
  assert.ok(css.includes('body.compact .sub-line.dim'), rel + ': второстепенные строки сворачиваются');
}
console.log('test_renderer_manual compact: OK');
