const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('events');
const db = require('../src/db/database');
const sources = require('../src/services/subscriptionSources');
const health = require('../src/services/subscriptionHealth');
const { app, scheduler, subscriptionConfig } = require('../src/index');
const { hashPassword } = require('../src/utils/passwords');
const { link } = require('./fixtures');

const profile = {
  Name: 'Provider rules',
  GlobalProxy: 'true',
  DomainStrategy: 'IPIfNonMatch',
  RouteOrder: 'proxy-block-direct',
  DirectSites: ['geosite:category-ru'],
  DirectIp: ['geoip:ru'],
  ProxySites: ['domain:proxied.example'],
  ProxyIp: ['203.0.113.0/24'],
  BlockSites: ['geosite:category-ads'],
  BlockIp: ['198.51.100.0/24']
};
const routingLink = `happ://routing/onadd/${Buffer.from(JSON.stringify(profile)).toString('base64')}`;
const sourceBody = [link('one.example.com'), link('two.example.com')].join('\n');

test('admin routing toggle persists for manual servers while sources derive routing from the subscription', async t => {
  await db.initDb({ filePath: ':memory:' });
  db.run("INSERT INTO users (id, username, password, must_change_password) VALUES ('admin-test', 'test-admin', ?, 0), ('u', 'user', NULL, 0)", [hashPassword('test-password')]);
  let sourceResponse = { status: 200, body: sourceBody, headers: { etag: 'one', routing: routingLink } };
  scheduler.sync = (id, config, options) => sources.syncSource(id, config, { ...options,
    download: async () => sourceResponse });
  scheduler.checker.status = { available: true, version: subscriptionConfig.xrayVersion };
  scheduler.checker.check = async () => ({ status: 'healthy', successCount: subscriptionConfig.attempts, attemptCount: subscriptionConfig.attempts, targetId: 'primary', targetPriority: 0, latencyMs: 30, httpStatus: 204, attempts: [] });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { await scheduler.stop(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); db.closeDb(); });
  const request = (url, options = {}) => fetch(base + url, { redirect: 'manual', ...options });
  const post = (url, data, cookie) => request(url, { method: 'POST', headers: cookie ? { cookie } : {}, body: new URLSearchParams(data) });
  const login = await post('/admin/login', { username: 'test-admin', password: 'test-password' });
  const cookie = login.headers.get('set-cookie').split(';')[0];

  const newSourcePage = await (await request('/admin/subscription-sources/new', { headers: { cookie } })).text();
  const csrf = /name="_csrf" value="([a-f\d]+)"/.exec(newSourcePage)[1];
  assert.doesNotMatch(newSourcePage, /name="routing_enabled"/);
  assert.doesNotMatch(newSourcePage, /id="source-routing"/);
  const newServerPage = await (await request('/admin/servers/new', { headers: { cookie } })).text();
  assert.match(newServerPage, /name="routing_enabled"/);
  assert.match(newServerPage, /<option value="1" selected>/);

  const createdServer = await post('/admin/servers', { _csrf: csrf, link: link('manual.example.com'), name: 'Manual no route',
    credential_mode: 'original', routing_enabled: '0' }, cookie);
  assert.equal(createdServer.status, 302);
  const manual = db.get("SELECT * FROM servers WHERE name = 'Manual no route'");
  assert.equal(manual.routing_enabled, 0);
  await post(`/admin/servers/${manual.id}/assign-all`, { _csrf: csrf }, cookie);
  const editServerPage = await (await request(`/admin/servers/${manual.id}/edit`, { headers: { cookie } })).text();
  assert.match(editServerPage, /<option value="0" selected>/);

  const createdSource = await post('/admin/subscription-sources', { _csrf: csrf, name: 'Routed source',
    url: 'https://example.com/sub', is_active: '1' }, cookie);
  assert.equal(createdSource.status, 302);
  await scheduler.idle();
  const source = db.get("SELECT * FROM subscription_sources WHERE name = 'Routed source'");
  assert.deepEqual(JSON.parse(source.routing_json), {
    name: 'Provider rules', globalProxy: true, domainStrategy: 'IPIfNonMatch',
    routeOrder: ['proxy', 'block', 'direct'],
    directSites: ['geosite:category-ru'], directIp: ['geoip:ru'],
    proxySites: ['domain:proxied.example'], proxyIp: ['203.0.113.0/24'],
    blockSites: ['geosite:category-ads'], blockIp: ['198.51.100.0/24']
  });
  const editSourcePage = await (await request(`/admin/subscription-sources/${source.id}/edit`, { headers: { cookie } })).text();
  assert.doesNotMatch(editSourcePage, /name="routing_enabled"/);
  const assigned = await post('/admin/users/u/servers', { _csrf: csrf, servers: manual.id, sources: source.id, [`source_limits[${source.id}]`]: '3' }, cookie);
  assert.equal(assigned.status, 302);
  const now = Date.now();
  for (const node of health.getNodes(source.id)) {
    health.markStarted(node, node.id, now - 200);
    health.recordResult(node, node.id, { status: 'healthy', successCount: subscriptionConfig.attempts,
      attemptCount: subscriptionConfig.attempts, targetId: 'primary', targetPriority: 0, latencyMs: 30,
      checkedAddress: node.host, httpStatus: 204, attempts: [] }, subscriptionConfig, null, now - 100);
  }

  // Mixed manual unrouted + routed source: source nodes keep the delivered
  // routing profile, manual node adds none, and auto-select groups them apart.
  const happ = await (await request('/join/u/happ.json')).json();
  assert.equal(happ.length, 4);
  const manualProfile = happ.find(item => item.remarks === 'Manual no route');
  assert.ok(manualProfile);
  assert.equal(manualProfile.routing, undefined);
  const routedAuto = happ.find(item => item.remarks === 'Автовыбор (Provider rules)');
  assert.ok(routedAuto);
  assert.equal(routedAuto.routing.rules[0].balancerTag, 'bal');
  assert.deepEqual(routedAuto.routing.rules.map(rule => rule.outboundTag || rule.balancerTag),
    ['bal', 'bal', 'block', 'block', 'direct', 'direct', 'bal']);
  for (const item of happ.filter(entry => entry.remarks.startsWith('Routed source'))) {
    assert.deepEqual(item.routing.rules.map(rule => rule.outboundTag),
      ['proxy', 'proxy', 'block', 'block', 'direct', 'direct']);
  }

  // A later sync without routing metadata clears the source routing and all
  // source profiles omit routing rules; only the balancer catch-all remains.
  sourceResponse = { status: 200, body: sourceBody, headers: { etag: 'two' } };
  const updatedSource = await post(`/admin/subscription-sources/${source.id}`, { _csrf: csrf, name: 'Routed source',
    url: 'https://example.com/sub', sync_interval_seconds: '1800', is_active: '1' }, cookie);
  assert.equal(updatedSource.status, 302);
  await scheduler.idle();
  assert.equal(db.get('SELECT routing_json FROM subscription_sources WHERE id = ?', [source.id]).routing_json, null);
  const unroutedHapp = await (await request('/join/u/happ.json')).json();
  assert.equal(unroutedHapp.length, 4);
  const unroutedAuto = unroutedHapp.find(item => item.remarks === 'Автовыбор');
  assert.ok(unroutedAuto);
  assert.deepEqual(unroutedAuto.routing.rules, [{ network: 'tcp,udp', balancerTag: 'bal' }]);
  for (const item of unroutedHapp.filter(entry => entry !== unroutedAuto)) {
    assert.equal(item.routing, undefined);
  }

  await post(`/admin/servers/${manual.id}`, { _csrf: csrf, name: 'Manual no route', traffic_display: 'full',
    credential_mode: 'original', routing_enabled: '1', is_active: '1' }, cookie);
  assert.equal(db.get('SELECT routing_enabled FROM servers WHERE id = ?', [manual.id]).routing_enabled, 1);
  const routedHapp = await (await request('/join/u/happ.json')).json();
  const routedManual = routedHapp.find(item => item.remarks === 'Manual no route');
  assert.ok(routedManual.routing.rules.length >= 5);
  assert.ok(routedManual.routing.rules.some(rule => rule.outboundTag === 'direct'));
});
