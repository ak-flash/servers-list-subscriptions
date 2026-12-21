const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildHappConfig, buildHappConfigs } = require('../src/utils/happConfig');
const { UUID, link } = require('./fixtures');

test('Happ config wraps a VLESS server with routing, DNS, inbounds and standard outbounds', () => {
  const server = { id: 'node', name: 'My server', link: link('vpn.example.com'), origin: 'manual', credential_mode: 'original', traffic_limit: 0 };
  const config = buildHappConfig(server);
  assert.equal(config.remarks, 'My server');
  assert.deepEqual(config.log, { loglevel: 'warning' });
  assert.equal(config.routing.domainMatcher, 'hybrid');
  assert.equal(config.routing.rules.length, 5);
  assert.deepEqual(config.routing.rules.map(rule => rule.outboundTag), ['block', 'direct', 'proxy', 'direct', 'direct']);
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
