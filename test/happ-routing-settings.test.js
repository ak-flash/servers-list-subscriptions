const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('events');
const db = require('../src/db/database');
const { app, scheduler, subscriptionConfig } = require('../src/index');
const { KEY_HAPP_ROUTING } = require('../src/services/happRoutingSettings');
const { hashPassword } = require('../src/utils/passwords');
const { link } = require('./fixtures');

test('HTTP settings edit, validate and apply custom Happ routing rules', async t => {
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
  assert.match(settingsPage, /name="happRouting"/);
  assert.match(settingsPage, /domain:happ\.su/);
  assert.match(settingsPage, /id="resetHappRoutingBtn"/);
  const csrf = /name="_csrf" value="([a-f\d]+)"/.exec(settingsPage)[1];

  const malformed = await post('/admin/settings', { _csrf: csrf, happRouting: '{"rules": [' }, cookie);
  assert.equal(malformed.status, 200);
  assert.match(await malformed.text(), /некорректный JSON/);
  assert.equal(db.get('SELECT value FROM app_state WHERE key = ?', [KEY_HAPP_ROUTING]), null);

  const invalidRule = await post('/admin/settings', {
    _csrf: csrf, happRouting: JSON.stringify([{ domain: ['domain:a.example'], outboundTag: 'unknown' }])
  }, cookie);
  assert.equal(invalidRule.status, 200);
  assert.match(await invalidRule.text(), /outboundTag/);
  assert.equal(db.get('SELECT value FROM app_state WHERE key = ?', [KEY_HAPP_ROUTING]), null);

  const customText = JSON.stringify([
    { domain: ['domain:custom.example'], outboundTag: 'proxy' },
    { domain: ['geosite:category-ads'], outboundTag: 'block' }
  ], null, 2);
  const saved = await post('/admin/settings', { _csrf: csrf, proxyUrl: '', proxyMode: 'disabled', happRouting: customText }, cookie);
  assert.equal(saved.status, 302);
  assert.deepEqual(JSON.parse(db.get('SELECT value FROM app_state WHERE key = ?', [KEY_HAPP_ROUTING]).value), {
    domainMatcher: 'hybrid',
    domainStrategy: 'IPIfNonMatch',
    rules: [
      { domain: ['domain:custom.example'], outboundTag: 'proxy' },
      { domain: ['geosite:category-ads'], outboundTag: 'block' }
    ]
  });
  const loadedPage = await (await request('/admin/settings', { headers: { cookie } })).text();
  assert.match(loadedPage, /domain:custom\.example/);
  assert.match(loadedPage, /Используются сохранённые правила/);

  for (const [name, host] of [['Manual one', 'one.example.com'], ['Manual two', 'two.example.com']]) {
    const created = await post('/admin/servers', { _csrf: csrf, link: link(host), name, credential_mode: 'original' }, cookie);
    assert.equal(created.status, 302);
    const row = db.get('SELECT id FROM servers WHERE name = ?', [name]);
    assert.equal((await post(`/admin/servers/${row.id}/assign-all`, { _csrf: csrf }, cookie)).status, 302);
  }

  const happ = await (await request('/join/u/happ.json')).json();
  const single = happ.find(item => item.remarks === 'Manual one');
  assert.deepEqual(single.routing.rules, [
    { domain: ['domain:custom.example'], outboundTag: 'proxy' },
    { domain: ['geosite:category-ads'], outboundTag: 'block' }
  ]);
  const auto = happ.find(item => item.remarks === 'Автовыбор');
  assert.deepEqual(auto.routing.rules, [
    { domain: ['domain:custom.example'], balancerTag: 'bal' },
    { domain: ['geosite:category-ads'], outboundTag: 'block' },
    { network: 'tcp,udp', balancerTag: 'bal' }
  ]);

  const cleared = await post('/admin/settings', { _csrf: csrf, proxyUrl: '', proxyMode: 'disabled', happRouting: '' }, cookie);
  assert.equal(cleared.status, 302);
  assert.equal(db.get('SELECT value FROM app_state WHERE key = ?', [KEY_HAPP_ROUTING]), null);
  const restored = await (await request('/join/u/happ.json')).json();
  const restoredSingle = restored.find(item => item.remarks === 'Manual one');
  assert.ok(restoredSingle.routing.rules.some(rule => rule.domain?.includes('domain:happ.su')));
  assert.ok(!restoredSingle.routing.rules.some(rule => rule.domain?.includes('domain:custom.example')));
});
