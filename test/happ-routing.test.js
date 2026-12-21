const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseSubscription } = require('../src/utils/subscriptionParser');
const { happProfileRouting, manualProfileRouting, normalizeManualRoutingConfig, normalizeHappRoutingProfile, parseHappRoutingDirective } = require('../src/utils/happRouting');
const { link } = require('./fixtures');

const profile = {
  Name: 'Provider rules',
  GlobalProxy: 'true',
  DomainStrategy: 'IPIfNonMatch',
  RouteOrder: 'proxy-block-direct',
  DirectSites: ['geosite:category-ru', 'domain:example.ru'],
  DirectIp: ['geoip:ru', '10.0.0.0/8'],
  ProxySites: ['domain:proxied.example'],
  ProxyIp: ['203.0.113.0/24'],
  BlockSites: ['geosite:category-ads'],
  BlockIp: ['198.51.100.0/24']
};
const routingLink = () => `happ://routing/onadd/${Buffer.from(JSON.stringify(profile)).toString('base64')}`;
const nodes = [link('one.example.com'), link('two.example.com')].join('\n');

test('subscription routing deeplink is read from body, Base64 body and headers without becoming a node', () => {
  for (const [input, headers] of [
    [`${routingLink()}\n${nodes}`, {}],
    [Buffer.from(`${routingLink()}\n${nodes}`).toString('base64'), {}],
    [nodes, { routing: routingLink() }],
    [nodes, { Routing: routingLink() }],
    [nodes, { routing: `happ://routing/add/${Buffer.from(JSON.stringify(profile)).toString('base64url')}` }]
  ]) {
    const parsed = parseSubscription(input, { headers });
    assert.equal(parsed.complete, true);
    assert.equal(parsed.nodes.length, 2);
    assert.equal(parsed.report.unsupported, 0);
    assert.equal(parsed.routing.name, 'Provider rules');
    assert.deepEqual(parsed.routing.proxySites, ['domain:proxied.example']);
    assert.deepEqual(parsed.routing.routeOrder, ['proxy', 'block', 'direct']);
  }
});

test('subscription routing off, empty profiles and malformed deeplinks leave routing absent', () => {
  for (const route of [
    'happ://routing/off',
    `happ://routing/onadd/${Buffer.from(JSON.stringify({ Name: 'empty' })).toString('base64')}`,
    'happ://routing/onadd/!!!invalid!!!',
    'happ://routing/unknown/value'
  ]) {
    const parsed = parseSubscription(`${route}\n${nodes}`);
    assert.equal(parsed.complete, true, route);
    assert.equal(parsed.nodes.length, 2, route);
    assert.equal(parsed.routing, null, route);
  }
  const headerWins = parseSubscription(nodes, { headers: { routing: routingLink() } });
  assert.ok(headerWins.routing);
  const offHeader = parseSubscription(`${routingLink()}\n${nodes}`, { headers: { routing: 'happ://routing/off' } });
  assert.equal(offHeader.routing, null);
});

test('Happ profile rules convert to ordered Xray rules for proxy, block and direct categories', () => {
  const normalized = normalizeHappRoutingProfile(profile);
  const routing = happProfileRouting(normalized);
  assert.equal(routing.domainMatcher, 'hybrid');
  assert.equal(routing.domainStrategy, 'IPIfNonMatch');
  assert.deepEqual(routing.rules, [
    { domain: ['domain:proxied.example'], outboundTag: 'proxy' },
    { ip: ['203.0.113.0/24'], outboundTag: 'proxy' },
    { domain: ['geosite:category-ads'], outboundTag: 'block' },
    { ip: ['198.51.100.0/24'], outboundTag: 'block' },
    { domain: ['geosite:category-ru', 'domain:example.ru'], outboundTag: 'direct' },
    { ip: ['geoip:ru', '10.0.0.0/8'], outboundTag: 'direct' }
  ]);

  const balanced = happProfileRouting(normalized, { useBalancer: true });
  assert.equal(balanced.rules[0].balancerTag, 'bal');
  assert.deepEqual(balanced.rules.at(-1), { network: 'tcp,udp', balancerTag: 'bal' });

  const directByDefault = normalizeHappRoutingProfile({ ...profile, GlobalProxy: false });
  assert.deepEqual(happProfileRouting(directByDefault, { useBalancer: true }).rules.at(-1),
    { network: 'tcp,udp', outboundTag: 'direct' });
});

test('Happ routing directives reject malformed payloads and accept boolean strings', () => {
  assert.equal(parseHappRoutingDirective('happ://routing/onadd/@@@').action, 'invalid');
  assert.deepEqual(parseHappRoutingDirective('happ://routing/off'), { action: 'off', profile: null });
  const normalized = normalizeHappRoutingProfile({
    name: 'strings', GlobalProxy: 'false', DomainStrategy: 'AsIs', RouteOrder: 'direct-proxy-block',
    DirectSites: ['domain:a.example', 'domain:a.example', '', 4], ProxyIp: ['1.2.3.4/32']
  });
  assert.equal(normalized.globalProxy, false);
  assert.equal(normalized.domainStrategy, 'AsIs');
  assert.deepEqual(normalized.routeOrder, ['direct', 'proxy', 'block']);
  assert.deepEqual(normalized.directSites, ['domain:a.example']);
});


test('manual Happ routing settings validate Xray rules and adapt them for leastPing balancers', () => {
  const normalized = normalizeManualRoutingConfig({
    domainMatcher: 'hybrid',
    domainStrategy: 'AsIs',
    rules: [
      { domain: 'domain:custom.example', outboundTag: 'proxy' },
      { ip: ['geoip:private', '10.0.0.0/8'], balancerTag: 'bal' },
      { network: 'tcp, udp', protocol: ['bittorrent'], outboundTag: 'direct' },
      { domain: ['geosite:category-ads'], outboundTag: 'block' }
    ]
  });
  assert.deepEqual(normalized, {
    domainMatcher: 'hybrid',
    domainStrategy: 'AsIs',
    rules: [
      { domain: ['domain:custom.example'], outboundTag: 'proxy' },
      { ip: ['geoip:private', '10.0.0.0/8'], balancerTag: 'bal' },
      { network: 'tcp,udp', protocol: ['bittorrent'], outboundTag: 'direct' },
      { domain: ['geosite:category-ads'], outboundTag: 'block' }
    ]
  });
  const single = manualProfileRouting(normalized);
  assert.equal(single.rules[1].balancerTag, undefined);
  assert.equal(single.rules[1].outboundTag, 'proxy');
  const auto = manualProfileRouting(normalized, { useBalancer: true });
  assert.deepEqual(auto.rules[0], { domain: ['domain:custom.example'], balancerTag: 'bal' });
  assert.deepEqual(auto.rules[1], { ip: ['geoip:private', '10.0.0.0/8'], balancerTag: 'bal' });
  assert.deepEqual(auto.rules.at(-1), { network: 'tcp,udp', balancerTag: 'bal' });

  const directFallback = manualProfileRouting([{ domain: ['domain:a.example'], outboundTag: 'proxy' },
    { outboundTag: 'direct' }], { useBalancer: true });
  assert.deepEqual(directFallback.rules.at(-1), { outboundTag: 'direct' });

  const existingTcpUdpCatchAll = manualProfileRouting([
    { domain: ['domain:a.example'], outboundTag: 'proxy' },
    { network: 'tcp,udp', outboundTag: 'proxy' }
  ], { useBalancer: true });
  assert.deepEqual(existingTcpUdpCatchAll.rules, [
    { domain: ['domain:a.example'], balancerTag: 'bal' },
    { network: 'tcp,udp', balancerTag: 'bal' }
  ]);

  assert.deepEqual(normalizeManualRoutingConfig([{ port: '443,8443', sourcePort: 1080, outboundTag: 'proxy' }]).rules,
    [{ port: '443,8443', sourcePort: '1080', outboundTag: 'proxy' }]);
  for (const invalid of [
    null,
    {},
    [],
    { rules: [] },
    { rules: [{ domain: ['domain:a'], outboundTag: 'unknown' }] },
    { rules: [{ domain: ['domain:a'], outboundTag: 'proxy', balancerTag: 'bal' }] },
    { rules: [{ domain: ['domain:a'] }] },
    { rules: [{ unknown: true, outboundTag: 'direct' }] },
    { rules: [{ network: 'icmp', outboundTag: 'direct' }] },
    { rules: [{ port: 'abc', outboundTag: 'direct' }] }
  ]) {
    assert.throws(() => normalizeManualRoutingConfig(invalid), JSON.stringify(invalid));
  }
});
