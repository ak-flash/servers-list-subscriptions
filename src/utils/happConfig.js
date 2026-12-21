const { parseSubscriptionNode } = require('./subscriptionParser');
const { buildXrayConfig } = require('./xrayConfigBuilder');
const { effectiveLink, extractNameFromLink } = require('./linkBuilder');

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

function happRouting() {
  return {
    domainMatcher: 'hybrid',
    domainStrategy: 'IPIfNonMatch',
    rules: [
      { domain: ['geosite:category-ads'], outboundTag: 'block' },
      { protocol: ['bittorrent'], outboundTag: 'direct' },
      { domain: ['domain:habr.com', 'domain:apkmirror.com'], outboundTag: 'proxy' },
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
    ]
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

function buildHappConfig(server) {
  const link = effectiveLink(server);
  if (!link) return null;
  const parsed = parseSubscriptionNode(link);
  if (!parsed.config || parsed.capability !== 'supported') return null;

  const built = buildXrayConfig(parsed.config, parsed.config.host, parsed.config.port, { user: 'happ', password: 'happ' });
  const outbound = { ...built.outbounds[0], tag: 'proxy' };
  preserveOriginalCredential(outbound, parsed.config, link);
  if (parsed.config.protocol === 'hysteria2') {
    outbound.streamSettings = {
      ...outbound.streamSettings,
      hysteriaSettings: { version: 2, ...outbound.streamSettings.hysteriaSettings },
      finalmask: { quicParams: { congestion: 'bbr' } }
    };
  }

  return {
    log: { loglevel: 'warning' },
    dns: happDns(),
    routing: happRouting(),
    inbounds: happInbounds(),
    outbounds: [
      outbound,
      { tag: 'direct', protocol: 'freedom' },
      { tag: 'block', protocol: 'blackhole' }
    ],
    remarks: extractNameFromLink(link) || server.name
  };
}

function buildHappConfigs(servers) {
  return servers.map(buildHappConfig).filter(Boolean);
}

module.exports = { buildHappConfig, buildHappConfigs, happDns, happRouting, happInbounds };
