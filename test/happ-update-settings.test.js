const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('events');
const db = require('../src/db/database');
const { app, scheduler, subscriptionConfig } = require('../src/index');
const { KEY_HAPP_UPDATE_INTERVAL } = require('../src/services/proxySettings');
const { hashPassword } = require('../src/utils/passwords');
const { link } = require('./fixtures');

test('HTTP settings set, validate and hand Happ subscription auto-update to the user', async t => {
  await db.initDb({ filePath: ':memory:' });
  db.run("INSERT INTO users (id, username, password, must_change_password) VALUES ('admin-test', 'test-admin', ?, 0), ('u', 'user', NULL, 0)", [hashPassword('test-password')]);
  scheduler.checker.status = { available: true, version: subscriptionConfig.xrayVersion };
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { await scheduler.stop(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); db.closeDb(); });
  const request = (url, options = {}) => fetch(base + url, { redirect: 'manual', ...options });
  const post = (url, data, cookie) => request(url, { method: 'POST', headers: cookie ? { cookie } : {}, body: new URLSearchParams(data) });
  const login = await post('/admin/login', { username: 'test-admin', password: 'test-password' });
  const cookie = login.headers.get('set-cookie').split(';')[0];

  const settingsPage = await (await request('/admin/settings', { headers: { cookie } })).text();
  const csrf = /name="_csrf" value="([a-f\d]+)"/.exec(settingsPage)[1];
  assert.match(settingsPage, /id="happUpdateIntervalHours"[^>]*value="0"/);

  const created = await post('/admin/servers', { _csrf: csrf, link: link('one.example.com'), name: 'Manual one', credential_mode: 'original' }, cookie);
  assert.equal(created.status, 302);
  const row = db.get('SELECT id FROM servers WHERE name = ?', ['Manual one']);
  assert.equal((await post(`/admin/servers/${row.id}/assign-all`, { _csrf: csrf }, cookie)).status, 302);

  const readProfile = async () => {
    const response = await request('/join/u');
    const decoded = Buffer.from(await response.text(), 'base64').toString('utf8');
    return { header: response.headers.get('profile-update-interval'), decoded };
  };

  const initial = await readProfile();
  assert.equal(initial.header, '0');
  assert.ok(initial.decoded.includes('#profile-update-interval: 0'));
  assert.equal((await request('/join/u/happ.json')).headers.get('profile-update-interval'), '0');

  const saved = await post('/admin/settings', {
    _csrf: csrf, proxyUrl: '', proxyMode: 'disabled', happUpdateIntervalHours: '6'
  }, cookie);
  assert.equal(saved.status, 302);
  assert.equal(db.get('SELECT value FROM app_state WHERE key = ?', [KEY_HAPP_UPDATE_INTERVAL]).value, '6');
  const custom = await readProfile();
  assert.equal(custom.header, '6');
  assert.ok(custom.decoded.includes('#profile-update-interval: 6'));
  assert.equal((await request('/join/u/happ.json')).headers.get('profile-update-interval'), '6');

  const invalid = await post('/admin/settings', {
    _csrf: csrf, proxyUrl: '', proxyMode: 'disabled', happUpdateIntervalHours: '731'
  }, cookie);
  assert.equal(invalid.status, 200);
  const invalidPage = await invalid.text();
  assert.match(invalidPage, /Интервал автообновления Happ \(0 — настраивает пользователь\): допустимо 0–730/);
  assert.match(invalidPage, /id="happUpdateIntervalHours"[^>]*value="731"/);
  assert.equal(db.get('SELECT value FROM app_state WHERE key = ?', [KEY_HAPP_UPDATE_INTERVAL]).value, '6');
  assert.equal((await readProfile()).header, '6');

  const disabled = await post('/admin/settings', {
    _csrf: csrf, proxyUrl: '', proxyMode: 'disabled', happUpdateIntervalHours: '0'
  }, cookie);
  assert.equal(disabled.status, 302);
  assert.equal(db.get('SELECT value FROM app_state WHERE key = ?', [KEY_HAPP_UPDATE_INTERVAL]).value, '0');
  const off = await readProfile();
  assert.equal(off.header, '0');
  assert.ok(off.decoded.includes('#profile-update-interval: 0'));
  assert.equal((await request('/join/u/happ.json')).headers.get('profile-update-interval'), '0');
  const disabledPage = await (await request('/admin/settings', { headers: { cookie } })).text();
  assert.match(disabledPage, /id="happUpdateIntervalHours"[^>]*value="0"/);
});
