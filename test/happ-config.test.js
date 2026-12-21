const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildHappAutoConfig, buildHappConfig, buildHappConfigs, buildHappSubscription, happSkippedServers } = require('../src/utils/happConfig');
const { UUID, link } = require('./fixtures');

test('Happ config wraps a VLESS server with routing, DNS, inbounds and standard outbounds', () => {
  const server = { id: 'node', name: 'My server', link: link('vpn.example.com'), origin: 'manual', credential_mode: 'original', traffic_limit: 0 };
  const config = buildHappConfig(server);
  assert.equal(config.remarks, 'My server');
  assert.deepEqual(config.log, { loglevel: 'warning' });
  assert.equal(config.routing.domainMatcher, 'hybrid');
  assert.equal(config.routing.rules.length, 5);
  assert.deepEqual(config.routing.rules.map(rule => rule.outboundTag), ['block', 'direct', 'proxy', 'direct', 'direct']);
  assert.ok(config.routing.rules[2].domain.includes('domain:happ.su'), 'happ.su must bypass the blanket .su direct rule');
  assert.equal(config.dns.queryStrategy, 'UseIPv4');
  assert.equal(config.inbounds.length, 3);
  assert.deepEqual(config.outbounds.map(outbound => outbound.tag), ['proxy', 'direct', 'block']);
  assert.equal(config.outbounds[0].protocol, 'vless');
  assert.equal(config.outbounds[0].settings.vnext[0].address, 'vpn.example.com');
  assert.equal(config.outbounds[0].settings.vnext[0].port, 443);
  assert.equal(config.outbounds[0].settings.vnext[0].users[0].id, UUID);
});

test('Happ config preserves the exact case of a VLESS credential', () => {
  const server = { id: 'node', name: 'Case', link: 'vless://Fluffy_VPN-zKZUa4Ie@case.example.com:443?security=tls&type=tcp#Case',
    origin: 'manual', credential_mode: 'original', traffic_limit: 0 };
  const config = buildHappConfig(server);
  assert.equal(config.outbounds[0].settings.vnext[0].users[0].id, 'Fluffy_VPN-zKZUa4Ie');
});

test('Happ config emits REALITY publicKey accepted by older cores', () => {
  const raw = 'vless://12b18374-4592-4492-a1a4-9281ee27c133@213.165.59.193:443?type=tcp&security=reality&pbk=miIonqa1ZCte0k85gxqWaMzZ3k5GO83F6le4U5pM3GI&fp=firefox&sni=d.skyrealm.ru&sid=64e557b406dc&spx=%2F&flow=xtls-rprx-vision#Reality';
  const server = { id: 'reality', name: 'Reality', link: raw, origin: 'source', credential_mode: 'original', traffic_limit: 0 };
  const outbound = buildHappConfig(server).outbounds[0];
  assert.equal(outbound.streamSettings.realitySettings.publicKey, 'miIonqa1ZCte0k85gxqWaMzZ3k5GO83F6le4U5pM3GI');
  assert.equal(outbound.streamSettings.realitySettings.password, undefined);
  assert.equal(outbound.settings.vnext[0].users[0].flow, 'xtls-rprx-vision');
});

test('Happ config keeps original Hysteria2 credentials and options', () => {
  const raw = 'hy2://5опароап6@backup2.ak-vps.ru:443/?sni=backup2.ak-vps.ru&alpn=h3#Hysteria2';
  const server = { id: 'hy2', name: 'HY2', link: raw, origin: 'manual', credential_mode: 'original', traffic_limit: 0 };
  const config = buildHappConfig(server);
  const outbound = config.outbounds[0];
  assert.equal(config.remarks, 'HY2');
  assert.equal(outbound.tag, 'proxy');
  assert.equal(outbound.protocol, 'hysteria');
  assert.deepEqual(outbound.settings, { version: 2, address: 'backup2.ak-vps.ru', port: 443 });
  assert.deepEqual(outbound.streamSettings.hysteriaSettings, { version: 2, auth: '5опароап6' });
  assert.equal(outbound.streamSettings.tlsSettings.serverName, 'backup2.ak-vps.ru');
  assert.deepEqual(outbound.streamSettings.tlsSettings.alpn, ['h3']);
  assert.deepEqual(outbound.streamSettings.finalmask, { quicParams: { congestion: 'bbr' } });
});

test('Happ config applies per-user UUID for override mode and skips unsupported links', () => {
  const override = { id: 'override', name: 'Override', link: link('override.example.com'), origin: 'manual', credential_mode: 'user_override',
    user_server_uuid: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', traffic_limit: 0 };
  const config = buildHappConfig(override);
  assert.equal(config.outbounds[0].settings.vnext[0].users[0].id, override.user_server_uuid);
  const unsupported = { id: 'ss', name: 'SS', link: 'ss://opaque.example/secret', origin: 'manual', credential_mode: 'original', traffic_limit: 0 };
  assert.equal(buildHappConfig(unsupported), null);
  assert.deepEqual(buildHappConfigs([override, unsupported]).map(item => item.remarks), ['Override']);
});

test('Happ subscription adds leastPing auto-select profiles for ordinary and LTE nodes', () => {
  const server = (id, host, name, extra = {}) => ({ id, name, link: link(host, '', name), origin: 'manual', credential_mode: 'original', traffic_limit: 0, ...extra });
  const servers = [
    server('a', 'a.example.com', 'Finland'),
    server('b', 'b.example.com', 'Sweden'),
    server('lte1', 'lte1.example.com', 'Germany LTE', { special: true, traffic_label: '78.9 GB' }),
    server('lte2', 'lte2.example.com', 'Poland LTE', { special: true, traffic_label: '78.9 GB' })
  ];
  const configs = buildHappSubscription(servers);
  assert.deepEqual(configs.map(item => item.remarks), [
    'Автовыбор',
    'Автовыбор LTE | Осталось: 78.9 GB',
    'Finland', 'Sweden', 'Germany LTE', 'Poland LTE'
  ]);

  const [ordinary, lte] = configs;
  assert.deepEqual(ordinary.outbounds.map(outbound => outbound.tag), ['proxy-0', 'proxy-1', 'direct', 'block']);
  assert.deepEqual(ordinary.routing.balancers, [{
    tag: 'bal', selector: ['proxy-0', 'proxy-1'], strategy: { type: 'leastPing' }, fallbackTag: 'proxy-0'
  }]);
  assert.deepEqual(ordinary.burstObservatory.subjectSelector, ['proxy']);
  // HTTPS probes are harder to satisfy with a captive portal or a node that
  // only forwards the TCP handshake; more samples make a flaky LTE link usable.
  assert.deepEqual(ordinary.burstObservatory.pingConfig, {
    destination: 'https://www.gstatic.com/generate_204', interval: '2m', timeout: '10s', sampling: 3
  });
  assert.equal(ordinary.routing.rules.find(rule => rule.domain?.includes('domain:habr.com')).balancerTag, 'bal');
  assert.equal(ordinary.routing.rules.find(rule => rule.domain?.includes('domain:habr.com')).outboundTag, undefined);
  assert.deepEqual(ordinary.routing.rules.at(-1), { network: 'tcp,udp', balancerTag: 'bal' });
  assert.deepEqual(lte.outbounds.map(outbound => outbound.tag), ['proxy-0', 'proxy-1', 'direct', 'block']);

  // A single node already is a choice; no redundant auto profile.
  assert.deepEqual(buildHappSubscription([servers[0], servers[2]]).map(item => item.remarks), ['Finland', 'Germany LTE']);
});

test('Happ auto-select prefers a health-checked node as its fallback', () => {
  const manual = { id: 'manual', name: 'Manual LTE', link: link('manual.example.com', '', 'Manual LTE'),
    origin: 'manual', credential_mode: 'original', traffic_limit: 0, special: true };
  const checked = { id: 'checked', name: 'Checked LTE', link: link('checked.example.com', '', 'Checked LTE'),
    origin: 'source', credential_mode: 'original', traffic_limit: 0, special: true,
    latency_ms: 42, last_checked_at: Date.now(), checked_address: '203.0.113.7' };
  const configs = buildHappSubscription([manual, checked]);
  const auto = configs.find(item => item.remarks === 'Автовыбор LTE');
  assert.deepEqual(auto.routing.balancers[0].selector, ['proxy-0', 'proxy-1']);
  // leastPing may have no data on the first run; the fallback must be the node
  // the service actually verified instead of the unprobed manual one.
  assert.equal(auto.routing.balancers[0].fallbackTag, 'proxy-1');
});

test('Happ auto-select falls back to the first node when nothing is verified', () => {
  const manual = id => ({ id, name: `${id} LTE`, link: link(`${id}.example.com`, '', `${id} LTE`),
    origin: 'manual', credential_mode: 'original', traffic_limit: 0, special: true });
  const auto = buildHappSubscription([manual('a'), manual('b')]).find(item => item.remarks === 'Автовыбор LTE');
  assert.equal(auto.routing.balancers[0].fallbackTag, 'proxy-0');
});

test('Happ auto-select label is omitted when LTE sources report different quotas', () => {
  const make = (id, traffic) => ({ id, name: `${id} LTE`, link: link(`${id}.example.com`, '', `${id} LTE`),
    origin: 'source', credential_mode: 'original', traffic_limit: 0, special: true, traffic_label: traffic });
  const configs = buildHappSubscription([make('a', '10 GB'), make('b', '20 GB')]);
  assert.equal(configs[0].remarks, 'Автовыбор LTE');
});

test('Happ config omits routing for servers with routing disabled and keeps it enabled by default', () => {
  const server = { id: 'node', name: 'No routing', link: link('noroute.example.com'), origin: 'manual',
    credential_mode: 'original', traffic_limit: 0, routing_enabled: 0 };
  const config = buildHappConfig(server);
  assert.equal(config.routing, undefined);
  assert.deepEqual(config.outbounds.map(outbound => outbound.tag), ['proxy', 'direct', 'block']);
  assert.equal(config.outbounds[0].settings.vnext[0].address, 'noroute.example.com');
  assert.equal('routing' in config, false);
  assert.equal(buildHappConfig({ ...server, routing_enabled: 1 }).routing.rules.length, 5);
  assert.equal(buildHappConfig({ ...server, routing_enabled: undefined }).routing.rules.length, 5);
});

test('Happ auto-select stays a single profile per kind even when nodes have different routing', () => {
  const make = (id, routing, extra = {}) => ({ id, name: id, link: link(`${id}.example.com`, '', id),
    origin: 'manual', credential_mode: 'original', traffic_limit: 0, routing_enabled: routing, ...extra });
  const configs = buildHappSubscription([
    make('a', 1), make('b', 1), make('c', 0), make('d', 0),
    make('lte1', 0, { special: true }), make('lte2', 0, { special: true })
  ]);
  assert.deepEqual(configs.map(item => item.remarks), [
    'Автовыбор',
    'Автовыбор LTE',
    'a', 'b', 'c', 'd', 'lte1', 'lte2'
  ]);
  const routedAuto = configs[0];
  assert.equal(routedAuto.routing.rules.length, 6);
  assert.equal(routedAuto.routing.balancers[0].selector.length, 4);
  assert.deepEqual(routedAuto.outbounds.map(outbound => outbound.tag),
    ['proxy-0', 'proxy-1', 'proxy-2', 'proxy-3', 'direct', 'block']);
  const lteAuto = configs[1];
  assert.deepEqual(lteAuto.routing.rules, [{ network: 'tcp,udp', balancerTag: 'bal' }]);
  assert.equal(lteAuto.routing.balancers[0].selector.length, 2);
  for (const name of ['c', 'd', 'lte1', 'lte2']) {
    assert.equal(configs.find(item => item.remarks === name).routing, undefined);
  }
});


test('Happ source profiles take routing rules from the subscription and omit them when absent', () => {
  const base = { id: 'src', name: 'Source node', link: link('source.example.com', '', 'Source node'),
    origin: 'source', credential_mode: 'original', traffic_limit: 0 };
  const profile = {
    name: 'Provider', globalProxy: true, domainStrategy: 'IPIfNonMatch', routeOrder: ['proxy', 'block', 'direct'],
    proxySites: ['domain:proxy.example'], proxyIp: ['203.0.113.0/24'],
    blockSites: ['geosite:category-ads'], blockIp: [],
    directSites: ['geosite:category-ru'], directIp: ['geoip:ru']
  };
  const routed = buildHappConfig({ ...base, routing_profile: profile });
  assert.deepEqual(routed.routing, {
    domainMatcher: 'hybrid',
    domainStrategy: 'IPIfNonMatch',
    rules: [
      { domain: ['domain:proxy.example'], outboundTag: 'proxy' },
      { ip: ['203.0.113.0/24'], outboundTag: 'proxy' },
      { domain: ['geosite:category-ads'], outboundTag: 'block' },
      { domain: ['geosite:category-ru'], outboundTag: 'direct' },
      { ip: ['geoip:ru'], outboundTag: 'direct' }
    ]
  });
  for (const server of [{ ...base, routing_profile: null }, base]) {
    const config = buildHappConfig(server);
    assert.equal(config.routing, undefined);
    assert.equal('routing' in config, false);
  }
});

test('Happ auto-select ignores per-node routing profiles while individual nodes keep them', () => {
  const make = (id, routing_profile) => ({ id, name: id, link: link(`${id}.example.com`, '', id),
    origin: 'source', credential_mode: 'original', traffic_limit: 0, routing_profile });
  const profile = {
    name: 'Provider', globalProxy: true, domainStrategy: 'IPIfNonMatch', routeOrder: ['block', 'proxy', 'direct'],
    proxySites: ['domain:proxy.example'], proxyIp: [], blockSites: ['geosite:category-ads'], blockIp: [],
    directSites: ['geosite:category-ru'], directIp: []
  };
  const configs = buildHappSubscription([
    make('a', profile), make('b', profile), make('c', null), make('d', null)
  ]);
  assert.deepEqual(configs.map(item => item.remarks), ['Автовыбор', 'a', 'b', 'c', 'd']);
  assert.deepEqual(configs[0].routing.rules, [
    { domain: ['geosite:category-ads'], outboundTag: 'block' },
    { protocol: ['bittorrent'], outboundTag: 'direct' },
    { domain: ['domain:habr.com', 'domain:apkmirror.com', 'domain:happ.su'], balancerTag: 'bal' },
    {
      domain: [
        'geosite:private', 'domain:ifconfig.me', 'domain:checkip.amazonaws.com', 'domain:ipify.org',
        'domain:2ip.io', 'domain:ru', 'domain:su', 'domain:xn--p1ai',
        'geosite:category-ip-geo-detect', 'geosite:apple', 'geosite:apple-pki', 'geosite:f-droid',
        'geosite:yandex', 'geosite:vk', 'geosite:category-ru'
      ],
      outboundTag: 'direct'
    },
    { ip: ['geoip:ru', 'geoip:private'], outboundTag: 'direct' },
    { network: 'tcp,udp', balancerTag: 'bal' }
  ]);
  assert.equal(configs[0].routing.balancers[0].selector.length, 4);
  assert.deepEqual(configs[1].routing.rules, [
    { domain: ['geosite:category-ads'], outboundTag: 'block' },
    { domain: ['domain:proxy.example'], outboundTag: 'proxy' },
    { domain: ['geosite:category-ru'], outboundTag: 'direct' }
  ]);
  assert.equal(configs[3].routing, undefined);
});

test('Happ auto-select reuses a routing profile shared by every node', () => {
  const profile = {
    name: 'Provider', globalProxy: true, domainStrategy: 'IPIfNonMatch', routeOrder: ['block', 'proxy', 'direct'],
    proxySites: ['domain:proxy.example'], proxyIp: [], blockSites: ['geosite:category-ads'], blockIp: [],
    directSites: ['geosite:category-ru'], directIp: []
  };
  const make = id => ({ id, name: id, link: link(`${id}.example.com`, '', id),
    origin: 'source', credential_mode: 'original', traffic_limit: 0, routing_profile: profile });
  const configs = buildHappSubscription([make('a'), make('b')]);
  assert.deepEqual(configs.map(item => item.remarks), ['Автовыбор', 'a', 'b']);
  assert.deepEqual(configs[0].routing.rules, [
    { domain: ['geosite:category-ads'], outboundTag: 'block' },
    { domain: ['domain:proxy.example'], balancerTag: 'bal' },
    { domain: ['geosite:category-ru'], outboundTag: 'direct' },
    { network: 'tcp,udp', balancerTag: 'bal' }
  ]);
});


test('custom manual routing settings apply to routed manual profiles and adapt to auto-select balancers', () => {
  const routing = {
    domainMatcher: 'hybrid',
    domainStrategy: 'AsIs',
    rules: [
      { domain: ['domain:custom.example'], outboundTag: 'proxy' },
      { domain: ['geosite:category-ads'], outboundTag: 'block' },
      { outboundTag: 'direct' }
    ]
  };
  const manual = id => ({ id, name: id, link: link(`${id}.example.com`, '', id), origin: 'manual',
    credential_mode: 'original', traffic_limit: 0 });
  assert.deepEqual(buildHappConfig(manual('a'), { routing }).routing, routing);
  assert.equal(buildHappConfig({ ...manual('a'), routing_enabled: 0 }, { routing }).routing, undefined);

  const auto = buildHappAutoConfig([manual('a'), manual('b')], 'Автовыбор', { mode: 'default' }, { routing });
  assert.deepEqual(auto.routing.rules, [
    { domain: ['domain:custom.example'], balancerTag: 'bal' },
    { domain: ['geosite:category-ads'], outboundTag: 'block' },
    { outboundTag: 'direct' }
  ]);

  const sourceProfile = {
    name: 'Provider', globalProxy: true, domainStrategy: 'IPIfNonMatch', routeOrder: ['proxy', 'direct'],
    proxySites: ['domain:provider.example'], proxyIp: [], blockSites: [], blockIp: [],
    directSites: ['geosite:category-ru'], directIp: []
  };
  const source = { ...manual('s'), origin: 'source', routing_profile: sourceProfile };
  assert.deepEqual(buildHappConfig(source, { routing }).routing.rules, [
    { domain: ['domain:provider.example'], outboundTag: 'proxy' },
    { domain: ['geosite:category-ru'], outboundTag: 'direct' }
  ]);
});

test('Happ keeps a profile when its display name has control characters or is too long', () => {
  const base = { id: 'node', link: link('vpn.example.com'), origin: 'manual', credential_mode: 'user_override',
    user_server_uuid: UUID, traffic_limit: 0 };
  for (const name of ['a\nb', 'a\u0000b', 'x'.repeat(300)]) {
    const config = buildHappConfig({ ...base, name });
    assert.ok(config, `profile must survive name ${JSON.stringify(name.slice(0, 8))}`);
    assert.doesNotMatch(config.remarks, /[\u0000-\u001f\u007f]/u);
    assert.ok(config.remarks.length <= 161);
    assert.equal(config.outbounds[0].settings.vnext[0].users[0].id, UUID);
  }
});

test('Happ reports why a server is missing from the JSON subscription', () => {
  const good = { id: 'ok', name: 'OK', link: link('vpn.example.com'), origin: 'manual', credential_mode: 'original', traffic_limit: 0 };
  const unsupported = { id: 'ss', name: 'SS', link: 'ss://opaque.example/secret', origin: 'manual', credential_mode: 'original', traffic_limit: 0 };
  assert.deepEqual(happSkippedServers([good]), []);
  assert.deepEqual(happSkippedServers([good, unsupported]).map(item => ({ id: item.id, reason: item.reason })), [{ id: 'ss', reason: 'unsupported' }]);
  assert.deepEqual(buildHappConfigs([good, unsupported]).map(config => config.remarks), ['OK']);
});
