const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('events');
const db = require('../src/db/database');
const sources = require('../src/services/subscriptionSources');
const { app, scheduler, subscriptionConfig } = require('../src/index');
const { hashPassword } = require('../src/utils/passwords');
const { link, UUID } = require('./fixtures');

test('HTTP end-to-end: admin CRUD/jobs/CSRF, source-only assignments, Base64/JSON/QR and empty/disabled responses', async t => {
  await db.initDb({ filePath: ':memory:' });
  db.run("INSERT INTO users (id, username, password, must_change_password) VALUES ('admin-test', 'test-admin', ?, 0), ('u', '<script>test</script>', NULL, 0)", [hashPassword('test-password')]);
  scheduler.sync = (id, config, options) => sources.syncSource(id, config, { ...options,
    download: async () => ({ status: 200, body: [link('one.example.com'), link('two.example.com')].join('\n'), headers: { etag: 'one' } }) });
  scheduler.checker.status = { available: true, version: subscriptionConfig.xrayVersion };
  scheduler.checker.check = async () => ({ status: 'healthy', successCount: subscriptionConfig.attempts, attemptCount: subscriptionConfig.attempts, targetId: 'primary', targetPriority: 0, latencyMs: 30, httpStatus: 204, attempts: [] });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { await scheduler.stop(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); db.closeDb(); });
  const request = (url, options = {}) => fetch(base + url, { redirect: 'manual', ...options });
  const post = (url, data, cookie) => request(url, { method: 'POST', headers: cookie ? { cookie } : {}, body: new URLSearchParams(data) });
  const healthcheck = await request('/healthz');
  assert.equal(healthcheck.status, 200);
  assert.equal((await healthcheck.json()).status, 'ok');
  assert.equal((await request('/api/users/u/subscription-preview')).status, 401);
  assert.equal((await request('/api/background-queue')).status, 401);
  const oversized = await request('/admin/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'x'.repeat(300 * 1024) }) });
  assert.equal(oversized.status, 413);
  const login = await post('/admin/login', { username: 'test-admin', password: 'test-password' });
  assert.equal(login.status, 302);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const dashboard = await (await request('/admin', { headers: { cookie } })).text();
  assert.ok(dashboard.includes('Ручные серверы'));
  assert.ok(dashboard.includes('Пользователи'));
  const usersDashboard = await (await request('/admin?tab=users', { headers: { cookie } })).text();
  assert.ok(usersDashboard.includes('aria-selected="true"'));
  assert.ok(usersDashboard.includes('Найти'));
  assert.ok(usersDashboard.includes('id="links-modal"'));
  assert.ok(usersDashboard.includes('id="links-modal-username"'));
  assert.ok(usersDashboard.includes('showLinksModal'));
  assert.ok(usersDashboard.includes('data-show-links'));
  assert.ok(!/\son[a-z]+="/.test(usersDashboard));
  assert.ok(usersDashboard.includes('Обычная подписка'));
  assert.ok(usersDashboard.includes('С маршрутизацией (Happ)'));
  assert.ok(!usersDashboard.includes('showQrModal'));
  assert.ok(!usersDashboard.includes('id="qr-modal"'));
  const form = await (await request('/admin/subscription-sources/new', { headers: { cookie } })).text();
  const csrf = /name="csrf-token" content="([a-f\d]+)"/.exec(form)[1];
  const csrfInput = /name="_csrf" value="([a-f\d]+)"/.exec(form)[1];
  assert.equal(csrfInput, csrf);
  const forbidden = await post('/admin/subscription-sources', { name: 'Test', url: 'https://example.com' }, cookie);
  assert.equal(forbidden.status, 403);
  const created = await post('/admin/subscription-sources', { _csrf: csrf, name: 'Test source', url: 'https://example.com/private?token=secret-token', is_active: '1', authorization: 'Bearer secret-auth' }, cookie);
  assert.equal(created.status, 302);
  await scheduler.idle();
  const source = db.get('SELECT * FROM subscription_sources');
  const listing = await (await request('/admin/subscription-sources', { headers: { cookie } })).text();
  assert.ok(!listing.includes('secret-token'));
  assert.ok(!listing.includes('secret-auth'));
  assert.ok(listing.includes('Test source'));
  assert.equal(source.sync_status, 'success');
  assert.match(listing, />Обновлён<\/span>/);
  assert.match(listing, /data-queue-progress[^>]*max="1" value="1"/);
  const queueResponse = await request('/api/background-queue', { headers: { cookie } });
  assert.equal(queueResponse.status, 200);
  assert.equal(queueResponse.headers.get('cache-control'), 'no-store');
  const queue = await queueResponse.json();
  assert.equal(queue.queued, 0);
  assert.deepEqual(queue.progress, { total: 1, completed: 1 });
  assert.ok(!JSON.stringify(queue).includes('secret-token'));
  assert.ok(!JSON.stringify(queue).includes('secret-auth'));
  assert.doesNotMatch(listing, /status\.[a-z_]+|unit\.ms/);
  const englishListing = await (await request('/admin/subscription-sources?lang=en', { headers: { cookie } })).text();
  assert.match(englishListing, /<html lang="en">/);
  assert.match(englishListing, />Updated<\/span>/);
  assert.match(englishListing, /Background queue/);
  assert.match(englishListing, /Longest wait/);
  assert.doesNotMatch(englishListing, /status\.[a-z_]+|unit\.ms/);
  const cookieListing = await (await request('/admin/subscription-sources', { headers: { cookie: `${cookie}; locale=en` } })).text();
  assert.match(cookieListing, />Updated<\/span>/);
  const nodesPage = await (await request(`/admin/subscription-sources/${source.id}/nodes`, { headers: { cookie } })).text();
  assert.ok(nodesPage.includes('Каталог узлов'));
  assert.ok(nodesPage.includes('one.example.com'));
  assert.ok(nodesPage.includes('two.example.com'));
  for (const url of [`/admin/subscription-sources/${source.id}/edit`, `/admin/subscription-sources/${source.id}/nodes`, '/admin/users/u/servers']) {
    assert.equal((await request(url, { headers: { cookie } })).status, 200);
  }
  for (const month of ['', '?month=2026-01', '?month=../bad']) {
    const stats = await request(`/admin/stats${month}`, { headers: { cookie } });
    assert.equal(stats.status, 200);
    assert.ok((await stats.text()).includes('Общая статистика'));
  }
  const assigned = await post('/admin/users/u/servers', { _csrf: csrf, sources: source.id, [`source_limits[${source.id}]`]: '2', [`special_node_limits[${source.id}]`]: '3' }, cookie);
  assert.equal(assigned.status, 302);
  assert.equal(db.get('SELECT special_node_limit FROM user_subscription_sources WHERE user_id = ? AND source_id = ?', ['u', source.id]).special_node_limit, 3);
  const assignmentsPage = await (await request('/admin/users/u/servers', { headers: { cookie } })).text();
  assert.match(assignmentsPage, new RegExp(`name="special_node_limits\\[${source.id}\\]"[^>]*value="3"`));
  const assignAll = await post(`/admin/subscription-sources/${source.id}/assign-all`, { _csrf: csrf, node_limit: '3', special_node_limit: '1' }, cookie);
  assert.equal(assignAll.status, 302);
  assert.equal(db.get('SELECT special_node_limit FROM user_subscription_sources WHERE user_id = ? AND source_id = ?', ['u', source.id]).special_node_limit, 1);
  const editPage = await (await request(`/admin/subscription-sources/${source.id}/edit`, { headers: { cookie } })).text();
  assert.match(editPage, /id="all-users-special-node-limit"[^>]*value="1"/);
  assert.equal((await request('/join/u')).status, 404);
  const checking = await post(`/api/subscription-sources/${source.id}/check`, { _csrf: csrf }, cookie);
  assert.equal(checking.status, 202);
  const job = await checking.json();
  await scheduler.idle();
  assert.equal((await (await request(`/api/background-jobs/${job.jobId}`, { headers: { cookie } })).json()).state, 'completed');
  const profile = await request('/join/u');
  assert.equal(profile.status, 200);
  const body = await profile.text();
  const firstUris = Buffer.from(body, 'base64').toString('utf8').split('\n').filter(line => line.startsWith('vless://'));
  assert.equal(firstUris.length, 2);
  const decoded = Buffer.from(body, 'base64').toString('utf8');
  const uris = decoded.split('\n').filter(line => line.startsWith('vless://'));
  assert.equal(uris.length, 2);
  assert.ok(uris[0].includes(UUID));
  assert.ok(decoded.includes(`#profile-update-interval: ${profile.headers.get('profile-update-interval')}`));
  const json = await (await request('/join/u/json')).json();
  assert.deepEqual(json.servers.map(server => server.link), uris);
  assert.equal(json.servers[0].uuid, UUID);
  assert.equal(json.raw, body);
  const checkedNode = db.get('SELECT id FROM subscription_nodes WHERE source_id = ? ORDER BY id LIMIT 1', [source.id]);
  db.run("UPDATE subscription_node_health SET latency_ms = 1 WHERE node_id = ?", [checkedNode.id]);
  db.run("UPDATE subscription_node_health SET latency_ms = 999 WHERE node_id != ?", [checkedNode.id]);
  const refreshed = await request('/join/u');
  assert.equal(refreshed.status, 200);
  const refreshedUris = Buffer.from(await refreshed.text(), 'base64').toString('utf8').split('\n').filter(line => line.startsWith('vless://'));
  assert.equal(refreshedUris.length, 2);
  assert.ok(refreshedUris[0].includes('one.example.com') || refreshedUris[0].includes('two.example.com'));
  assert.equal(refreshed.headers.get('cache-control'), 'no-store');
  const qr = await (await request('/join/u/qr-img')).json();
  assert.match(qr.qrCode, /^data:image\/png;base64,/);
  assert.match(qr.subscriptionUrl, /\/join\/u#/);
  assert.match(qr.happUrl, /\/join\/u\/happ\.json$/);
  assert.match(qr.happQrCode, /^data:image\/png;base64,/);
  const qrPage = await (await request('/join/u/qr')).text();
  assert.ok(!qrPage.includes('<script>test</script>'));
  const preview = await (await request('/api/users/u/subscription-preview', { headers: { cookie } })).json();
  assert.equal(preview.servers.length, 2);
  assert.ok(!JSON.stringify(preview).includes(UUID));
  const createdManual = await post('/admin/servers', { _csrf: csrf, link: link('manual.example.com'), name: 'Manual server' }, cookie);
  assert.equal(createdManual.status, 302);
  const manualServer = db.get("SELECT * FROM servers WHERE name = 'Manual server'");
  const serverAssign = await post(`/admin/servers/${manualServer.id}/assign-all`, { _csrf: csrf }, cookie);
  assert.equal(serverAssign.status, 302);
  assert.equal(serverAssign.headers.get('location'), '/admin?tab=servers&assigned=1');
  const serversPage = await (await request('/admin?tab=servers', { headers: { cookie } })).text();
  assert.ok(!serversPage.includes(`action="/admin/servers/${manualServer.id}/assign-all"`));
  assert.ok(serversPage.includes('data-server-sort-list="desktop"'));
  assert.ok(serversPage.includes('data-server-sort-list="mobile"'));
  assert.ok(serversPage.includes('data-sort-handle'));
  assert.ok(serversPage.includes('/api/servers/reorder'));
  const assignedPage = await (await request(serverAssign.headers.get('location'), { headers: { cookie } })).text();
  assert.match(assignedPage, /Сервер привязан ко всем пользователям/);
  const manualAssignments = () => db.all('SELECT user_id, uuid FROM user_servers WHERE server_id = ? ORDER BY user_id', [manualServer.id]);
  const firstManualAssignments = manualAssignments();
  assert.deepEqual(firstManualAssignments.map(row => row.user_id), ['admin-test', 'u']);
  assert.ok(firstManualAssignments.every(row => /^[0-9a-f-]{36}$/.test(row.uuid)));
  await post(`/admin/servers/${manualServer.id}/assign-all`, { _csrf: csrf }, cookie);
  assert.deepEqual(manualAssignments(), firstManualAssignments);
  const displayForm = await (await request(`/admin/servers/${manualServer.id}/edit`, { headers: { cookie } })).text();
  assert.match(displayForm, /name="traffic_display"/);
  assert.ok(displayForm.includes(`action="/admin/servers/${manualServer.id}/assign-all"`));
  const displayUpdate = await post(`/admin/servers/${manualServer.id}`, { _csrf: csrf, traffic_limit: '10', traffic_display: 'remaining', is_active: '1' }, cookie);
  assert.equal(displayUpdate.status, 302);
  assert.equal(db.get('SELECT traffic_display FROM servers WHERE id = ?', [manualServer.id]).traffic_display, 'remaining');
  const displayEdit = await (await request(`/admin/servers/${manualServer.id}/edit`, { headers: { cookie } })).text();
  assert.match(displayEdit, /<option value="remaining" selected>/);
  await post(`/admin/servers/${manualServer.id}`, { _csrf: csrf, traffic_display: 'invalid', is_active: '1' }, cookie);
  assert.equal(db.get('SELECT traffic_display FROM servers WHERE id = ?', [manualServer.id]).traffic_display, 'full');
  const createdOriginal = await post('/admin/servers', { _csrf: csrf, link: link('original.example.com'), name: 'Original server', credential_mode: 'original' }, cookie);
  assert.equal(createdOriginal.status, 302);
  const originalServer = db.get("SELECT * FROM servers WHERE name = 'Original server'");
  assert.equal(originalServer.credential_mode, 'original');
  await post(`/admin/servers/${originalServer.id}/assign-all`, { _csrf: csrf }, cookie);
  const withOriginal = Buffer.from(await (await request('/join/u')).text(), 'base64').toString('utf8').split('\n');
  const originalLine = withOriginal.find(line => line.includes('original.example.com'));
  assert.ok(originalLine);
  assert.ok(originalLine.includes(UUID));
  assert.ok(!withOriginal.some(line => line.includes('original.example.com') && line.includes(db.get('SELECT uuid FROM user_servers WHERE user_id = ? AND server_id = ?', ['u', originalServer.id]).uuid)));
  const originalEdit = await (await request(`/admin/servers/${originalServer.id}/edit`, { headers: { cookie } })).text();
  assert.match(originalEdit, /<option value="original" selected>/);
  const userServersPage = await (await request('/admin/users/u/servers', { headers: { cookie } })).text();
  assert.ok(userServersPage.includes('UUID берётся из ссылки сервера и не изменяется.'));
  assert.ok(userServersPage.includes('data-manual-sort-list'));
  assert.ok(userServersPage.includes('data-manual-sort-handle'));
  assert.ok(userServersPage.includes('name="server_order"'));
  const hy2Raw = 'hy2://5опароап6@backup2.ak-vps.ru:443/?sni=backup2.ak-vps.ru&alpn=h3#Hysteria2';
  const createdHy2 = await post('/admin/servers', { _csrf: csrf, link: hy2Raw, name: 'HY2 server', credential_mode: 'original' }, cookie);
  assert.equal(createdHy2.status, 302);
  const hy2Server = db.get("SELECT * FROM servers WHERE name = 'HY2 server'");
  assert.equal(hy2Server.link, hy2Raw);
  const hy2Page = await (await request('/admin?tab=servers&serverSearch=HY2', { headers: { cookie } })).text();
  assert.ok(hy2Page.includes('backup2.ak-vps.ru'));
  assert.match(hy2Page, /HYSTERIA2/);
  await post(`/admin/servers/${hy2Server.id}/assign-all`, { _csrf: csrf }, cookie);
  const hy2Json = await (await request('/join/u/json')).json();
  const hy2Entry = hy2Json.servers.find(server => server.host === 'backup2.ak-vps.ru');
  assert.ok(hy2Entry);
  assert.equal(hy2Entry.protocol, 'hysteria2');
  assert.equal(hy2Entry.password, '5опароап6');
  assert.equal(hy2Entry.sni, 'backup2.ak-vps.ru');
  assert.deepEqual(hy2Entry.alpn, ['h3']);
  assert.equal(decodeURIComponent(new URL(hy2Entry.link).username), '5опароап6');
  db.run('UPDATE subscription_sources SET metadata_json = ? WHERE id = ?', [
    JSON.stringify({ remaining_traffic: Math.round(78.9 * 1024 ** 3), notice_total: 80 * 1024 ** 3 }), source.id
  ]);
  const happResponse = await request('/join/u/happ.json');
  assert.equal(happResponse.status, 200);
  assert.match(happResponse.headers.get('content-type'), /application\/json/);
  assert.match(happResponse.headers.get('profile-title'), /^base64:/);
  const announce = happResponse.headers.get('announce');
  assert.match(announce, /^base64:/);
  assert.equal(Buffer.from(announce.slice(7), 'base64').toString('utf8'), '🟢 Остаток трафика: 78.9/80 GB');
  const happ = await happResponse.json();
  assert.ok(Array.isArray(happ));
  assert.ok(happ.every(item => item.dns && item.inbounds.length === 3));
  assert.ok(happ.filter(item => ['Manual server', 'Original server', 'HY2 server', 'Автовыбор'].includes(item.remarks))
    .every(item => item.routing && item.routing.rules.length >= 5));
  const sourceProfiles = happ.filter(item => item.remarks.startsWith('Test source - '));
  assert.equal(sourceProfiles.length, 2);
  assert.ok(sourceProfiles.every(item => item.routing === undefined));
  const happAuto = happ.find(item => item.remarks === 'Автовыбор');
  assert.ok(happAuto);
  assert.equal(happAuto.routing.balancers[0].strategy.type, 'leastPing');
  assert.deepEqual(happAuto.burstObservatory.subjectSelector, ['proxy']);
  assert.ok(happAuto.routing.rules.some(rule => rule.balancerTag === 'bal' && rule.domain?.includes('domain:habr.com')));
  const happHy2 = happ.find(item => item.remarks === 'HY2 server');
  assert.ok(happHy2);
  assert.equal(happHy2.outbounds[0].settings.address, 'backup2.ak-vps.ru');
  assert.equal(happHy2.outbounds[0].streamSettings.hysteriaSettings.auth, '5опароап6');
  assert.deepEqual(happHy2.outbounds[0].streamSettings.tlsSettings.alpn, ['h3']);
  const happOriginal = happ.find(item => item.remarks === 'Original server');
  assert.ok(happOriginal);
  assert.equal(happOriginal.outbounds[0].settings.vnext[0].users[0].id, UUID);
  assert.deepEqual(await (await request('/join/u/happ')).json(), happ);
  const happDebug = await (await request('/join/u/happ.json?debug=1')).json();
  assert.deepEqual(happDebug.profiles, happ);
  assert.deepEqual(happDebug.skipped, []);

  const reorderRequest = (order, headers = {}) => request('/api/servers/reorder', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ order })
  });
  assert.equal((await reorderRequest([hy2Server.id])).status, 401);
  assert.equal((await reorderRequest([hy2Server.id], { cookie })).status, 403);
  const reorderHeaders = { cookie, 'x-csrf-token': csrf };
  assert.equal((await reorderRequest([hy2Server.id, hy2Server.id], reorderHeaders)).status, 400);
  assert.equal((await reorderRequest(['missing-server'], reorderHeaders)).status, 404);
  const reorderForm = new URLSearchParams();
  reorderForm.append('_csrf', csrf);
  reorderForm.append('order[]', hy2Server.id);
  reorderForm.append('order[]', manualServer.id);
  reorderForm.append('order[]', originalServer.id);
  const reorderFormResponse = await request('/admin/servers/reorder', { method: 'POST', headers: { cookie }, body: reorderForm });
  assert.equal(reorderFormResponse.status, 302);
  assert.equal(reorderFormResponse.headers.get('location'), '/admin?tab=servers');
  assert.deepEqual(db.all('SELECT id FROM servers ORDER BY sort_order ASC, created_at DESC, id DESC').map(row => row.id),
    [hy2Server.id, manualServer.id, originalServer.id]);
  const reorderResponse = await reorderRequest([originalServer.id, hy2Server.id, manualServer.id], reorderHeaders);
  assert.equal(reorderResponse.status, 200);
  assert.deepEqual((await reorderResponse.json()).order, [originalServer.id, hy2Server.id, manualServer.id]);
  assert.deepEqual(db.getPaginatedServers({ perPage: 10 }).rows.map(server => server.id),
    [originalServer.id, hy2Server.id, manualServer.id]);
  const orderedAssignments = new URLSearchParams();
  orderedAssignments.append('_csrf', csrf);
  for (const id of [manualServer.id, hy2Server.id, originalServer.id]) orderedAssignments.append('servers', id);
  for (const id of [originalServer.id, hy2Server.id, manualServer.id]) orderedAssignments.append('server_order', id);
  orderedAssignments.append('sources', source.id);
  orderedAssignments.append(`source_limits[${source.id}]`, '2');
  orderedAssignments.append(`special_node_limits[${source.id}]`, '3');
  const orderedAssignmentsResponse = await request('/admin/users/u/servers', { method: 'POST', headers: { cookie }, body: orderedAssignments });
  assert.equal(orderedAssignmentsResponse.status, 302);
  const orderedJson = await (await request('/join/u/json')).json();
  assert.deepEqual(orderedJson.servers.slice(0, 3).map(server => server.host),
    ['original.example.com', 'backup2.ak-vps.ru', 'manual.example.com']);
  const originalCheck = scheduler.checker.check;
  const bulkChecks = [];
  scheduler.checker.check = async (node, options) => {
    const parsedNode = JSON.parse(node.normalized_config_json);
    bulkChecks.push({ host: parsedNode.host, options });
    await new Promise(resolve => setTimeout(resolve, 10));
    return { status: 'healthy', latencyMs: 30, targetId: 'primary', errorCode: null, errorMessage: null };
  };
  db.run('UPDATE servers SET is_active = 0 WHERE id = ?', [originalServer.id]);
  try {
    const bulkResponse = await request('/api/servers/check', { method: 'POST', headers: { cookie, 'x-csrf-token': csrf } });
    assert.equal(bulkResponse.status, 200);
    assert.match(bulkResponse.headers.get('content-type'), /application\/x-ndjson/);
    const events = (await bulkResponse.text()).trim().split('\n').map(line => JSON.parse(line));
    assert.equal(events[0].type, 'start');
    assert.equal(events[0].total, 2);
    assert.deepEqual(new Set(events[0].ids), new Set([manualServer.id, hy2Server.id]));
    const streamedResults = events.filter(event => event.type === 'result');
    assert.equal(streamedResults.length, 2);
    assert.ok(streamedResults.every(event => event.result.status === 'healthy' && event.total === 2));
    assert.deepEqual(events.at(-1), { type: 'done', total: 2, completed: 2 });
    assert.equal(bulkChecks.length, 2);
    assert.ok(bulkChecks.every(check => !check.host.includes('original.example.com')));
    assert.ok(bulkChecks.every(check => check.options.config.deadlineMs <= 10000));
  } finally {
    scheduler.checker.check = originalCheck;
    db.run('UPDATE servers SET is_active = 1 WHERE id = ?', [originalServer.id]);
  }
  db.run("UPDATE users SET is_active = 0 WHERE id = 'u'");
  for (const suffix of ['', '/json', '/happ', '/happ.json', '/qr', '/qr-img']) assert.equal((await request(`/join/u${suffix}`)).status, 404);
});

test('HTTP statistics: request pagination, month filters, validation and escaping', async t => {
  const currentMonth = '2026-03';
  t.mock.timers.enable({ apis: ['Date'], now: new Date(`${currentMonth}-15T12:00:00Z`) });
  await db.initDb({ filePath: ':memory:' });
  const username = '<script>stats-user</script>';
  const ipAddress = '"><svg/onload=alert(1)>';
  const userAgent = '"><img src=x onerror=alert(2)>';
  db.run("INSERT INTO users (id, username, password, must_change_password) VALUES ('admin-stats', 'stats-admin', ?, 0), ('stats-user', ?, NULL, 0)", [hashPassword('test-password'), username]);
  db.transaction(() => {
    for (let id = 1; id <= 25; id++) {
      const requestedAt = id === 1 ? '2026-03-01 00:00:00' : id === 2 ? '2026-03-31 23:59:59' : '2026-03-15 12:00:00';
      db.run('INSERT INTO subscription_requests (id, user_id, requested_at, ip_address, user_agent) VALUES (?, ?, ?, ?, ?)',
        [id, 'stats-user', requestedAt, id === 25 ? ipAddress : `198.51.100.${id}`, id === 25 ? userAgent : `StatsTest/${id}`]);
    }
    db.run("INSERT INTO subscription_requests (id, user_id, requested_at) VALUES (101, 'stats-user', '2026-02-28 23:59:59'), (102, 'stats-user', '2026-04-01 00:00:00')");
  });
  const monthIds = [2, ...Array.from({ length: 23 }, (_, index) => 25 - index), 1];
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); db.closeDb(); });
  const request = (url, options = {}) => fetch(base + url, { redirect: 'manual', ...options });
  const render = t.mock.method(app, 'render');
  const login = await request('/admin/login', { method: 'POST', body: new URLSearchParams({ username: 'stats-admin', password: 'test-password' }) });
  assert.equal(login.status, 302);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const statsPage = async (url = '/admin/stats') => {
    const response = await request(url, { headers: { cookie } });
    assert.equal(response.status, 200, url);
    const html = await response.text();
    const call = render.mock.calls.at(-1);
    assert.equal(call.arguments[0], 'stats');
    return { ...call.arguments[1], html };
  };
  const requestLinks = html => {
    const nav = /<nav\b[^>]*\bdata-pagination=["']requests["'][^>]*>[\s\S]*?<\/nav>/.exec(html)?.[0];
    return [...(nav || '').matchAll(/\bhref=["']([^"']+)["']/g)].map(match => new URL(match[1].replace(/&amp;/g, '&'), base));
  };
  const assertMonthOptions = (result, months, selectedMonth = currentMonth) => {
    assert.deepEqual(result.availableMonths, months);
    assert.equal(result.selectedMonth, selectedMonth);
    const select = /<select\b[^>]*\bid=["']stats-month["'][^>]*>[\s\S]*?<\/select>/.exec(result.html)?.[0];
    assert.ok(select);
    assert.match(select, /\bname=["']month["']/);
    const options = [...select.matchAll(/<option\b([^>]*)>([\s\S]*?)<\/option>/g)].map(match => ({
      value: /\bvalue=["']([^"']*)["']/.exec(match[1])?.[1],
      selected: /(?:^|\s)selected(?:\s|=|$)/.test(match[1])
    }));
    assert.deepEqual(options.map(option => option.value), months);
    const selected = options.filter(option => option.selected).map(option => option.value);
    assert.deepEqual(selected, [selectedMonth]);
  };
  const assertUrl = (url, page, month) => {
    const target = new URL(url, base);
    assert.equal(target.origin, base);
    assert.equal(target.pathname, '/admin/stats');
    assert.equal(target.hash, '#requests');
    assert.deepEqual(target.searchParams.getAll('month'), [month]);
    const queryPages = target.searchParams.getAll('requestPage');
    assert.ok(queryPages.length === 1 || (page === 1 && queryPages.length === 0));
    assert.equal(queryPages[0] || '1', String(page));
    assert.ok([...target.searchParams.keys()].every(key => key === 'month' || key === 'requestPage'));
  };
  const assertPage = (result, expectedIds, page, total, pages, month = currentMonth) => {
    const totalPages = Math.max(1, Math.ceil(total / 10));
    const from = total ? (page - 1) * 10 + 1 : 0;
    const to = Math.min(page * 10, total);
    assert.equal(result.totalRequests, total);
    assert.equal(result.selectedMonth, month);
    assert.deepEqual(result.requestPagination, { page, perPage: 10, total, totalPages, from, to, pages });
    assert.deepEqual(result.lastRequests.map(row => row.id), expectedIds);
    assert.ok(result.lastRequests.length <= 10);
    for (const number of pages.filter(value => value !== null)) assertUrl(result.requestPageUrl(number), number, month);
    const ids = [...result.html.matchAll(/\bdata-request-id=["'](\d+)["']/g)].map(match => Number(match[1]));
    assert.deepEqual([...new Set(ids)], expectedIds);
    assert.equal(ids.length, expectedIds.length * 2);
    for (const id of expectedIds) assert.equal(ids.filter(value => value === id).length, 2);
    const info = /\bdata-pagination-info=["']requests["'][^>]*>\s*Показаны\s+(\d+)\s*–\s*(\d+)\s+из\s+(\d+)\s+запросов/.exec(result.html);
    if (totalPages > 1) {
      assert.match(result.html, /<nav\b[^>]*\baria-label=["']Пагинация запросов["']/);
      assert.match(result.html, /<nav\b[^>]*\bdata-pagination=["']requests["']/);
      assert.ok(info);
    }
    if (info) assert.deepEqual(info.slice(1).map(Number), [from, to, total]);
    const links = requestLinks(result.html);
    assert.ok(links.length <= 9);
    for (const target of links) {
      const number = Number(target.searchParams.get('requestPage') || '1');
      assert.ok(Number.isSafeInteger(number) && number >= 1 && number <= totalPages);
      assertUrl(target, number, month);
    }
  };

  await t.test('request pages require authentication', async () => {
    const renderCount = render.mock.callCount();
    for (const url of ['/admin/stats', '/admin/stats?month=2026-03&requestPage=2']) {
      const response = await request(url);
      assert.equal(response.status, 302);
      assert.equal(response.headers.get('location'), '/admin/login');
    }
    assert.equal(render.mock.callCount(), renderCount);
  });

  await t.test('current month defaults to three disjoint pages in timestamp then descending ID order', async () => {
    const seen = [];
    for (let page = 1; page <= 3; page++) {
      const result = await statsPage(page === 1 ? '/admin/stats' : `/admin/stats?requestPage=${page}`);
      assertPage(result, monthIds.slice((page - 1) * 10, page * 10), page, 25, [1, 2, 3]);
      seen.push(...result.lastRequests.map(row => row.id));
    }
    assert.deepEqual(seen, monthIds);
    assert.equal(new Set(seen).size, 25);
    assertPage(await statsPage('/admin/stats?requestPage=2'), monthIds.slice(10, 20), 2, 25, [1, 2, 3]);
    assertPage(await statsPage('/admin/stats?requestPage=1'), monthIds.slice(0, 10), 1, 25, [1, 2, 3]);
  });

  await t.test('month filtering includes its boundaries and pagination links preserve the filter', async () => {
    let url = '/admin/stats?month=2026-03';
    const seen = [];
    for (let page = 1; page <= 3; page++) {
      const result = await statsPage(url);
      assertPage(result, monthIds.slice((page - 1) * 10, page * 10), page, 25, [1, 2, 3], '2026-03');
      seen.push(...result.lastRequests.map(row => row.id));
      const links = requestLinks(result.html);
      if (page > 1) assert.ok(links.some(target => Number(target.searchParams.get('requestPage') || '1') === page - 1));
      if (page < 3) {
        const next = links.find(target => target.searchParams.get('requestPage') === String(page + 1));
        assert.ok(next);
        url = `${next.pathname}${next.search}${next.hash}`;
      }
    }
    assert.deepEqual(seen, monthIds);
    assertPage(await statsPage('/admin/stats?month=2026-02&requestPage=2'), [101], 1, 1, [1], '2026-02');
  });

  await t.test('request-only months appear in the filter and keep their selection', async () => {
    const months = ['2026-04', '2026-03', '2026-02'];
    assertMonthOptions(await statsPage(), months);
    assertMonthOptions(await statsPage('/admin/stats?month=2026-03&requestPage=2'), months, '2026-03');
    const emptyMonth = await statsPage('/admin/stats?month=2026-05');
    assertPage(emptyMonth, [], 1, 0, [1], '2026-05');
    assertMonthOptions(emptyMonth, [...months, '2026-05'], '2026-05');
  });

  await t.test('valid out-of-range integers clamp to the last page', async () => {
    for (const page of ['4', '99999', String(Number.MAX_SAFE_INTEGER)]) {
      assertPage(await statsPage(`/admin/stats?requestPage=${page}`), monthIds.slice(20), 3, 25, [1, 2, 3]);
      assertPage(await statsPage(`/admin/stats?month=2026-03&requestPage=${page}`), monthIds.slice(20), 3, 25, [1, 2, 3], '2026-03');
    }
    assertPage(await statsPage('/admin/stats?requestPage=0002'), monthIds.slice(10, 20), 2, 25, [1, 2, 3]);
  });

  await t.test('malformed, repeated and unsafe page inputs default to the first page', async () => {
    const invalid = ['', '0', '-2', '2.5', '2.0', 'NaN', 'Infinity', '-Infinity', '2foo', '2e0', '0x2', '+2', ' 2', '2 ', '2\n', '2\r', '2\t', '2\0', '1,2',
      String(Number.MAX_SAFE_INTEGER + 1), '9007199254740993', '9'.repeat(400), '2; DROP TABLE subscription_requests;--', '<script>alert(1)</script>'];
    for (const requestPage of invalid) {
      const query = new URLSearchParams({ month: '2026-03', requestPage });
      assertPage(await statsPage(`/admin/stats?${query}`), monthIds.slice(0, 10), 1, 25, [1, 2, 3], '2026-03');
    }
    for (const query of ['requestPage=2&requestPage=3', 'requestPage=2&requestPage=2', 'requestPage[]=2', 'requestPage[0]=2', 'requestPage[value]=2']) {
      assertPage(await statsPage(`/admin/stats?${query}`), monthIds.slice(0, 10), 1, 25, [1, 2, 3]);
    }
    assert.equal(db.get('SELECT COUNT(*) AS count FROM subscription_requests').count, 27);
  });

  await t.test('invalid, empty or repeated months fall back to the current month in pagination URLs', async () => {
    for (const query of ['month=', 'month=%3Cscript%3Ealert(1)%3C%2Fscript%3E', 'month=2026-03&month=2026-03', 'month=2026-02&month=2026-04', 'month[]=2026-03', 'month=2026-00', 'month=2026-13', 'month=2026-03%0A']) {
      assertPage(await statsPage(`/admin/stats?${query}&requestPage=2`), monthIds.slice(10, 20), 2, 25, [1, 2, 3]);
    }
  });

  await t.test('request usernames, IP addresses and user agents remain escaped', async () => {
    const result = await statsPage('/admin/stats?month=2026-03');
    assertPage(result, monthIds.slice(0, 10), 1, 25, [1, 2, 3], '2026-03');
    for (const value of [username, ipAddress, userAgent]) assert.equal(result.html.includes(value), false);
    assert.ok(result.html.includes('&lt;script&gt;stats-user&lt;/script&gt;'));
    assert.ok(result.html.includes('&#34;&gt;&lt;svg/onload=alert(1)&gt;'));
    assert.ok(result.html.includes('&#34;&gt;&lt;img src=x onerror=alert(2)&gt;'));
  });

  await t.test('large result sets use bounded page numbers and null ellipses at each boundary', async () => {
    const extraIds = Array.from({ length: 82 }, (_, index) => 200 + index);
    db.transaction(() => {
      for (const id of extraIds) db.run("INSERT INTO subscription_requests (id, user_id, requested_at) VALUES (?, 'stats-user', '2026-03-15 12:00:00')", [id]);
    });
    const ids = [monthIds[0], ...extraIds.reverse(), ...monthIds.slice(1)];
    for (const [page, pages] of [
      [1, [1, 2, 3, 4, 5, null, 11]],
      [4, [1, 2, 3, 4, 5, null, 11]],
      [5, [1, null, 4, 5, 6, null, 11]],
      [7, [1, null, 6, 7, 8, null, 11]],
      [8, [1, null, 7, 8, 9, 10, 11]],
      [11, [1, null, 7, 8, 9, 10, 11]]
    ]) {
      assertPage(await statsPage(`/admin/stats?month=2026-03&requestPage=${page}`), ids.slice((page - 1) * 10, page * 10), page, 107, pages, '2026-03');
    }
  });

  await t.test('month choices retain the 24 recent default and append older selected months', async () => {
    const months = Array.from({ length: 26 }, (_, index) => `${2020 + Math.floor(index / 12)}-${String(index % 12 + 1).padStart(2, '0')}`);
    db.transaction(() => {
      for (const month of months) db.run("INSERT INTO subscription_requests (user_id, requested_at) VALUES ('stats-user', ?)", [`${month}-15 12:00:00`]);
    });
    const recent = ['2026-04', '2026-03', '2026-02', ...months.slice().reverse()].slice(0, 24);
    assertMonthOptions(await statsPage(), recent);
    const olderMonth = await statsPage(`/admin/stats?month=${months[0]}`);
    assert.equal(olderMonth.totalRequests, 1);
    assertMonthOptions(olderMonth, [...recent, months[0]], months[0]);
    const emptyMonth = await statsPage('/admin/stats?month=2019-12');
    assertPage(emptyMonth, [], 1, 0, [1], '2019-12');
    assertMonthOptions(emptyMonth, [...recent, '2019-12'], '2019-12');
  });

  await t.test('empty months and an empty request log have a zero range on page one', async () => {
    const emptyMonth = await statsPage('/admin/stats?month=2026-05&requestPage=99999');
    assertPage(emptyMonth, [], 1, 0, [1], '2026-05');
    assert.match(emptyMonth.html, /Нет запросов подписок/);
    db.run('DELETE FROM subscription_requests');
    for (const query of ['', '?requestPage=99999', '?requestPage=NaN']) {
      const result = await statsPage(`/admin/stats${query}`);
      assertPage(result, [], 1, 0, [1]);
      assertMonthOptions(result, [currentMonth]);
      assert.match(result.html, /Нет запросов подписок/);
    }
  });
});

test('HTTP settings page: save proxy, check endpoint rejects when not configured', async t => {
  await db.initDb({ filePath: ':memory:' });
  db.run("INSERT INTO users (id, username, password, must_change_password) VALUES ('admin-test', 'test-admin', ?, 0)", [hashPassword('test-password')]);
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
  assert.ok(settingsPage.includes('HTTP-прокси'));
  const csrf = /name="_csrf" value="([a-f\d]+)"/.exec(settingsPage)[1];
  const saved = await post('/admin/settings', { _csrf: csrf, proxyUrl: 'http://proxy.example.com:3128', proxyMode: 'extra' }, cookie);
  assert.equal(saved.status, 302);
  assert.equal(db.get("SELECT value FROM app_state WHERE key = 'probe_http_proxy'").value.includes('proxy.example.com'), true);
  const configured = await (await request('/admin/settings', { headers: { cookie } })).text();
  assert.ok(configured.includes('proxy.example.com'));
  const check = await request('/api/settings/proxy/check', { method: 'POST', headers: { cookie, 'x-csrf-token': csrf } });
  assert.equal(check.status, 200);
  const body = await check.json();
  assert.equal(body.status, 'proxy_error');
  assert.ok(body.latencyMs === null || typeof body.latencyMs === 'number');
  const cleared = await post('/admin/settings', { _csrf: csrf, proxyUrl: '', proxyMode: 'extra' }, cookie);
  assert.equal(cleared.status, 302);
  const notConfigured = await request('/api/settings/proxy/check', { method: 'POST', headers: { cookie, 'x-csrf-token': csrf } });
  assert.equal(notConfigured.status, 400);
});

test('HTTP settings page: proxy stats and recheck-all trigger jobs', async t => {
  await db.initDb({ filePath: ':memory:' });
  db.run("INSERT INTO users (id, username, password, must_change_password) VALUES ('admin-test', 'test-admin', ?, 0)", [hashPassword('test-password')]);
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
  const settingsPage = await (await request('/admin/settings', { headers: { cookie } })).text();
  const csrf = /name="_csrf" value="([a-f\d]+)"/.exec(settingsPage)[1];
  await post('/admin/settings', { _csrf: csrf, proxyUrl: 'http://proxy.example.com:3128', proxyMode: 'extra' }, cookie);
  const withStats = await (await request('/admin/settings', { headers: { cookie } })).text();
  assert.ok(withStats.includes('Доступность узлов через прокси'));
  assert.ok(withStats.includes('Не проверено'));
  const recheck = await post('/admin/settings/recheck', { _csrf: csrf }, cookie);
  const recheckBody = await recheck.text();
  assert.ok(recheckBody.includes('Перепроверка узлов') || recheckBody.includes('перепроверка') || recheck.status === 200);
  assert.equal(recheck.status, 200);
});
