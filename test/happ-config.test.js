const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildHappConfig, buildHappConfigs, buildHappSubscription } = require('../src/utils/happConfig');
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
  assert.equal(ordinary.routing.rules.find(rule => rule.domain?.includes('domain:habr.com')).balancerTag, 'bal');
  assert.equal(ordinary.routing.rules.find(rule => rule.domain?.includes('domain:habr.com')).outboundTag, undefined);
  assert.deepEqual(ordinary.routing.rules.at(-1), { network: 'tcp,udp', balancerTag: 'bal' });
  assert.deepEqual(lte.outbounds.map(outbound => outbound.tag), ['proxy-0', 'proxy-1', 'direct', 'block']);

  // A single node already is a choice; no redundant auto profile.
  assert.deepEqual(buildHappSubscription([servers[0], servers[2]]).map(item => item.remarks), ['Finland', 'Germany LTE']);
});

test('Happ auto-select label is omitted when LTE sources report different quotas', () => {
  const make = (id, traffic) => ({ id, name: `${id} LTE`, link: link(`${id}.example.com`, '', `${id} LTE`),
    origin: 'source', credential_mode: 'original', traffic_limit: 0, special: true, traffic_label: traffic });
  const configs = buildHappSubscription([make('a', '10 GB'), make('b', '20 GB')]);
  assert.equal(configs[0].remarks, 'Автовыбор LTE');
});
