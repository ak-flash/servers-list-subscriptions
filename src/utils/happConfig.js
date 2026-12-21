const { parseSubscriptionNode } = require('./subscriptionParser');
const { buildXrayConfig } = require('./xrayConfigBuilder');
const { effectiveLink, extractNameFromLink, updateLinkRemark } = require('./linkBuilder');
const { isSpecialNodeName } = require('./specialNodes');
const { happProfileRouting, manualProfileRouting, normalizeHappRoutingProfile, routingProfileKey } = require('./happRouting');

const AUTO_SELECT_REMARK = 'Автовыбор';
const AUTO_SELECT_LTE_REMARK = 'Автовыбор LTE';
// Happ uses burstObservatory + a leastPing balancer to pick the fastest node
// inside one JSON profile. The selector prefix "proxy" covers proxy-0, proxy-1…
const AUTO_SELECT_PING = {
  // HTTPS, not plain HTTP: a node that only passes a TCP/HTTP handshake or
  // intercepts TLS must not win the balancer.
  destination: 'https://www.gstatic.com/generate_204',
  interval: '2m',
  timeout: '10s',
  sampling: 3
};

function happDns() {
  return {
    servers: [
      {
        address: 'https+local://77.88.8.8/dns-query',
        domains: [
          'geosite:category-ru',
          'geosite:yandex',
          'geosite:vk',
          'domain:ru',
          'domain:su',
          'domain:xn--p1ai'
        ],
        skipFallback: true
      },
      'https://8.8.4.4/dns-query',
      'https://8.8.8.8/dns-query',
      'https://1.1.1.1/dns-query'
    ],
    queryStrategy: 'UseIPv4'
  };
}

function happRouting(useBalancer = false) {
  const proxyRoute = useBalancer ? { balancerTag: 'bal' } : { outboundTag: 'proxy' };
  const rules = [
    { domain: ['geosite:category-ads'], outboundTag: 'block' },
    { protocol: ['bittorrent'], outboundTag: 'direct' },
    // happ.su is a foreign .su site that the blanket "domain:su" rule would
    // otherwise send direct and make unreachable behind RU ISP blocks.
    { domain: ['domain:habr.com', 'domain:apkmirror.com', 'domain:happ.su'], ...proxyRoute },
    {
      domain: [
        'geosite:private',
        'domain:ifconfig.me',
        'domain:checkip.amazonaws.com',
        'domain:ipify.org',
        'domain:2ip.io',
        'domain:ru',
        'domain:su',
        'domain:xn--p1ai',
        'geosite:category-ip-geo-detect',
        'geosite:apple',
        'geosite:apple-pki',
        'geosite:f-droid',
        'geosite:yandex',
        'geosite:vk',
        'geosite:category-ru'
      ],
      outboundTag: 'direct'
    },
    { ip: ['geoip:ru', 'geoip:private'], outboundTag: 'direct' }
  ];
  // Without an explicit catch-all Xray would use the first outbound (proxy-0)
  // for every unrouted connection, bypassing the leastPing balancer.
  if (useBalancer) rules.push({ network: 'tcp,udp', balancerTag: 'bal' });
  return {
    domainMatcher: 'hybrid',
    domainStrategy: 'IPIfNonMatch',
    rules
  };
}

function happInbounds() {
  return [
    {
      tag: 'socks-in',
      protocol: 'socks',
      listen: '127.0.0.1',
      port: 10808,
      settings: { udp: true },
      sniffing: { enabled: true, destOverride: ['http', 'tls', 'quic'] }
    },
    {
      tag: 'socks-sb',
      protocol: 'mixed',
      listen: '127.0.0.1',
      port: 2080,
      settings: { udp: true },
      sniffing: { enabled: true, destOverride: ['http', 'tls', 'quic'] }
    },
    {
      tag: 'http-in',
      protocol: 'http',
      listen: '127.0.0.1',
      port: 10809,
      sniffing: { enabled: true, destOverride: ['http', 'tls', 'quic'] }
    }
  ];
}

function preserveOriginalCredential(outbound, config, link) {
  try {
    if (config.protocol === 'vless' || config.protocol === 'trojan') {
      const credential = decodeURIComponent(new URL(link).username);
      if (!credential) return;
      if (config.protocol === 'vless') outbound.settings.vnext[0].users[0].id = credential;
      else outbound.settings.servers[0].password = credential;
    } else if (config.protocol === 'vmess') {
      const payload = link.slice(8).split(/[?#]/)[0];
      const data = JSON.parse(Buffer.from(payload, 'base64').toString('utf8'));
      if (typeof data.id === 'string' && data.id) outbound.settings.vnext[0].users[0].id = data.id;
    }
  } catch { /* Fall back to the normalized parser credential. */ }
}

// A display name becomes the link fragment. Control characters or an over-long
// name make the parser reject an otherwise valid connection, which used to drop
// the profile from Happ JSON while the plain link list still showed the server.
function safeRemark(name) {
  const text = typeof name === 'string' ? name : '';
  const chars = [...text];
  if (!/[\u0000-\u001f\u007f]/.test(text) && chars.length <= 160) return text;
  return [...text.replace(/[\u0000-\u001f\u007f]/g, ' ')].slice(0, 160).join('').trim();
}

function profileLink(server) {
  const link = effectiveLink(server);
  if (!link) return '';
  const name = extractNameFromLink(link);
  if (!name) return link;
  const safe = safeRemark(name);
  return safe === name ? link : updateLinkRemark(link, safe);
}

// Happ JSON needs one valid Xray outbound per server, so links that cannot be
// converted are omitted. Report the reason so an admin can see why a server is
// missing instead of guessing.
function happOutboundStatus(server) {
  const link = profileLink(server);
  if (!link) return { proxy: null, code: 'no_link', detail: null };
  const parsed = parseSubscriptionNode(link);
  if (!parsed.config || parsed.capability !== 'supported') {
    return { proxy: null, code: parsed.capability === 'unsupported' ? 'unsupported' : 'invalid_link', detail: parsed.error || null };
  }
  let built;
  try {
    built = buildXrayConfig(parsed.config, parsed.config.host, parsed.config.port, { user: 'happ', password: 'happ' });
  } catch (error) {
    return { proxy: null, code: 'outbound_failed', detail: (error && (error.message || error.code)) || null };
  }
  const outbound = { ...built.outbounds[0], tag: 'proxy' };
  preserveOriginalCredential(outbound, parsed.config, link);
  if (parsed.config.protocol === 'hysteria2') {
    outbound.streamSettings = {
      ...outbound.streamSettings,
      hysteriaSettings: { version: 2, ...outbound.streamSettings.hysteriaSettings },
      finalmask: { quicParams: { congestion: 'bbr' } }
    };
  }
  return { proxy: { outbound, name: extractNameFromLink(link) || safeRemark(server.name) }, code: null, detail: null };
}

function buildHappOutbound(server) {
  return happOutboundStatus(server).proxy;
}

function happSkippedServers(servers) {
  return (Array.isArray(servers) ? servers : []).flatMap(server => {
    const status = happOutboundStatus(server);
    if (status.proxy) return [];
    return [{
      id: server.id || null,
      name: safeRemark(server.name) || extractNameFromLink(effectiveLink(server)),
      reason: status.code,
      detail: status.detail
    }];
  });
}

function routingEnabled(server) {
  return !(server && (server.routing_enabled === 0 || server.routing_enabled === '0' || server.routing_enabled === false));
}

// Manual servers use the admin routing toggle (built-in split routing or no
// routing). Source nodes instead use the routing profile delivered by their
// subscription; absent routing rules stay absent.
function routingPolicy(server) {
  if (server && Object.prototype.hasOwnProperty.call(server, 'routing_profile')) {
    const profile = server.routing_profile ? normalizeHappRoutingProfile(server.routing_profile) : null;
    if (profile) return { key: `profile:${routingProfileKey(profile)}`, mode: 'profile', profile };
    return { key: 'none', mode: 'none' };
  }
  if (server && server.origin === 'source') return { key: 'none', mode: 'none' };
  return routingEnabled(server) ? { key: 'default', mode: 'default' } : { key: 'none', mode: 'none' };
}

function routingForPolicy(policy, { useBalancer = false, routing = null } = {}) {
  if (policy.mode === 'profile') return happProfileRouting(policy.profile, { useBalancer });
  if (policy.mode === 'default') {
    return routing ? manualProfileRouting(routing, { useBalancer }) : happRouting(useBalancer);
  }
  return null;
}

function buildHappConfig(server, { routing = null } = {}) {
  const proxy = buildHappOutbound(server);
  if (!proxy) return null;
  const config = {
    log: { loglevel: 'warning' },
    dns: happDns(),
    inbounds: happInbounds(),
    outbounds: [
      proxy.outbound,
      { tag: 'direct', protocol: 'freedom' },
      { tag: 'block', protocol: 'blackhole' }
    ],
    remarks: proxy.name
  };
  // "Without routing" or a source subscription without routing rules: no
  // split-routing rules or direct/block outbounds are referenced, so all
  // traffic including DNS goes through the proxy outbound.
  const routingConfig = routingForPolicy(routingPolicy(server), { routing });
  if (routingConfig) config.routing = routingConfig;
  return config;
}

function autoSelectTrafficLabel(servers) {
  const labels = [...new Set(servers.map(server => server.traffic_label).filter(Boolean))];
  return labels.length === 1 ? labels[0] : null;
}

function autoSelectRemark(base, servers) {
  const label = autoSelectTrafficLabel(servers);
  return label ? `${base} | Осталось: ${label}` : base;
}

// Manual servers are delivered without probe data, so an unverified first node
// may be exactly the one that does not work. Source nodes are only delivered
// after a successful health check; prefer one of those as the balancer's last
// resort. leastPing keeps choosing the fastest node while measurements exist.
function fallbackCandidate(server) {
  return server && server.origin === 'source' && Number.isFinite(server.latency_ms) &&
    server.latency_ms >= 0 && Boolean(server.last_checked_at);
}

// One JSON profile with all outbounds and a leastPing balancer, so Happ shows
// a single "Автовыбор" entry instead of asking the user to pick a node.
function buildHappAutoConfig(servers, remarks, policy, { routing = null } = {}) {
  if (!Array.isArray(servers) || servers.length < 2) return null;
  const proxies = servers.map(server => {
    const proxy = buildHappOutbound(server);
    return proxy ? { server, proxy } : null;
  }).filter(Boolean);
  if (proxies.length < 2) return null;
  const outbounds = proxies.map(({ proxy }, index) => ({ ...proxy.outbound, tag: `proxy-${index}` }));
  const verifiedIndex = proxies.findIndex(({ server }) => fallbackCandidate(server));
  const balancers = [{
    tag: 'bal',
    selector: outbounds.map(outbound => outbound.tag),
    strategy: { type: 'leastPing' },
    // If no probe result is available yet, leastPing returns an empty tag and
    // Xray uses this node. Never prefer an unverified node over a checked one.
    fallbackTag: outbounds[verifiedIndex >= 0 ? verifiedIndex : 0].tag
  }];
  if (typeof policy === 'boolean') policy = policy ? { mode: 'default' } : { mode: 'none' };
  if (!policy || !policy.mode) policy = servers.every(routingEnabled) ? { mode: 'default' } : { mode: 'none' };
  // A balancer needs an explicit catch-all rule. Without routing rules only
  // that rule is kept so the leastPing choice still works; with routing the
  // selected ruleset (built-in or delivered by the source) is emitted.
  let routingConfig;
  if (policy.mode === 'none') routingConfig = { balancers, rules: [{ network: 'tcp,udp', balancerTag: 'bal' }] };
  else {
    const base = policy.mode === 'profile'
      ? (happProfileRouting(policy.profile, { useBalancer: true }) || { rules: [] })
      : routing ? manualProfileRouting(routing, { useBalancer: true }) : happRouting(true);
    routingConfig = { ...base, balancers };
  }
  return {
    log: { loglevel: 'warning' },
    dns: happDns(),
    routing: routingConfig,
    inbounds: happInbounds(),
    outbounds: [
      ...outbounds,
      { tag: 'direct', protocol: 'freedom' },
      { tag: 'block', protocol: 'blackhole' }
    ],
    burstObservatory: { subjectSelector: ['proxy'], pingConfig: { ...AUTO_SELECT_PING } },
    remarks
  };
}

function buildHappConfigs(servers, options = {}) {
  return servers.map(server => buildHappConfig(server, options)).filter(Boolean);
}

// A balancer profile carries exactly one routing config, so grouping nodes by
// routing policy produced several "Автовыбор" entries (including an unneeded
// "без маршрутизации" one). Instead, each kind keeps a single profile: it uses
// the routing shared by all its nodes, or the standard service routing when the
// nodes disagree. An all-unrouted group stays unrouted, exactly like its
// individual connections.
function autoSelectConfigs(servers, baseRemark, options = {}) {
  if (!servers.length) return [];
  const policies = servers.map(routingPolicy);
  const shared = policies.every(policy => policy.key === policies[0].key);
  const policy = shared ? policies[0] : { key: 'default', mode: 'default' };
  return [buildHappAutoConfig(servers, autoSelectRemark(baseRemark, servers), policy, options)];
}

// Auto-selection profiles go first, matching the layout users know from other
// providers. Ordinary and LTE / base-station nodes are balanced separately so
// a slow LTE node never wins the common "Автовыбор" profile. Each kind gets a
// single profile; per-node routing stays on the individual connections.
function buildHappSubscription(servers, options = {}) {
  const special = server => Boolean(server.special) || isSpecialNodeName(server.name);
  const ordinaryServers = servers.filter(server => !special(server));
  const specialServers = servers.filter(special);
  return [
    ...autoSelectConfigs(ordinaryServers, AUTO_SELECT_REMARK, options),
    ...autoSelectConfigs(specialServers, AUTO_SELECT_LTE_REMARK, options),
    ...buildHappConfigs(servers, options)
  ].filter(Boolean);
}

module.exports = { buildHappConfig, buildHappConfigs, buildHappAutoConfig, buildHappSubscription, happSkippedServers, happDns, happRouting, happInbounds, routingEnabled, routingPolicy, AUTO_SELECT_REMARK, AUTO_SELECT_LTE_REMARK };
