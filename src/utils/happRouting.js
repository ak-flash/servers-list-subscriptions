const { TextDecoder } = require('util');

const DEFAULT_ROUTE_ORDER = ['block', 'proxy', 'direct'];
const DEFAULT_DOMAIN_STRATEGY = 'IPIfNonMatch';
const MAX_ROUTING_ENTRIES = 4096;
const MAX_ROUTING_ENTRY_LENGTH = 1024;

function decodeRoutingPayload(value) {
  const compact = String(value).trim().replace(/\s+/g, '');
  if (!compact || compact.length > 512 * 1024 || !/^[a-z\d+/_-]+={0,2}$/i.test(compact)) return null;
  const unpadded = compact.replace(/=+$/, '');
  if (unpadded.length % 4 === 1) return null;
  if (compact.includes('=') && compact.length % 4 !== 0) return null;
  const base64 = unpadded.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - unpadded.length % 4) % 4);
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.length > 384 * 1024) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function findField(record, names) {
  for (const name of names) {
    if (Object.prototype.hasOwnProperty.call(record, name)) return record[name];
  }
  const normalized = new Map();
  for (const [key, value] of Object.entries(record)) {
    normalized.set(key.replace(/[_\-\s]/g, '').toLowerCase(), value);
  }
  for (const name of names) {
    const value = normalized.get(name.replace(/[_\-\s]/g, '').toLowerCase());
    if (value !== undefined) return value;
  }
  return undefined;
}

function parseBoolean(value, fallback) {
  if (typeof value === 'boolean') return value;
  if (value === 1 || value === 0) return Boolean(value);
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase();
    if (['true', '1', 'yes', 'on'].includes(text)) return true;
    if (['false', '0', 'no', 'off'].includes(text)) return false;
  }
  return fallback;
}

function parseStringList(value, budget) {
  if (!Array.isArray(value) || !budget.remaining) return [];
  const seen = new Set();
  const result = [];
  for (const item of value) {
    if (typeof item !== 'string' || budget.remaining <= 0) continue;
    const text = item.trim();
    if (!text || text.length > MAX_ROUTING_ENTRY_LENGTH || /[\u0000-\u001f\u007f]/.test(text)) continue;
    if (seen.has(text)) continue;
    seen.add(text);
    result.push(text);
    budget.remaining--;
  }
  return result;
}

function parseDomainStrategy(value) {
  if (typeof value !== 'string') return DEFAULT_DOMAIN_STRATEGY;
  const key = value.trim().toLowerCase();
  if (key === 'asis') return 'AsIs';
  if (key === 'ipifnonmatch') return 'IPIfNonMatch';
  if (key === 'ipondemand') return 'IPOnDemand';
  return DEFAULT_DOMAIN_STRATEGY;
}

function parseRouteOrder(value) {
  const tokens = typeof value === 'string'
    ? value.toLowerCase().split(/[^a-z]+/).filter(Boolean)
    : Array.isArray(value) ? value.map(item => typeof item === 'string' ? item.trim().toLowerCase() : '') : [];
  const order = [];
  for (const token of tokens) {
    if (DEFAULT_ROUTE_ORDER.includes(token) && !order.includes(token)) order.push(token);
  }
  for (const category of DEFAULT_ROUTE_ORDER) {
    if (!order.includes(category)) order.push(category);
  }
  return order;
}

// Happ routing profiles arrive as `happ://routing/{add,onadd,off}` links in
// subscription headers or body lines (or their Base64 JSON payloads). Normalize
// only the fields needed to generate Xray routing for Happ JSON profiles.
function normalizeHappRoutingProfile(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const budget = { remaining: MAX_ROUTING_ENTRIES };
  const directSites = parseStringList(findField(input, ['DirectSites', 'directSites']), budget);
  const directIp = parseStringList(findField(input, ['DirectIp', 'directIp']), budget);
  const proxySites = parseStringList(findField(input, ['ProxySites', 'proxySites']), budget);
  const proxyIp = parseStringList(findField(input, ['ProxyIp', 'proxyIp']), budget);
  const blockSites = parseStringList(findField(input, ['BlockSites', 'blockSites']), budget);
  const blockIp = parseStringList(findField(input, ['BlockIp', 'blockIp']), budget);
  if (!directSites.length && !directIp.length && !proxySites.length && !proxyIp.length &&
      !blockSites.length && !blockIp.length) return null;
  const rawName = findField(input, ['Name', 'name']);
  const name = typeof rawName === 'string' ? rawName.trim().slice(0, 200) : '';
  return {
    name,
    globalProxy: parseBoolean(findField(input, ['GlobalProxy', 'globalProxy']), true),
    domainStrategy: parseDomainStrategy(findField(input, ['DomainStrategy', 'domainStrategy'])),
    routeOrder: parseRouteOrder(findField(input, ['RouteOrder', 'routeOrder'])),
    directSites, directIp, proxySites, proxyIp, blockSites, blockIp
  };
}

function parseHappRoutingDirective(value) {
  if (typeof value !== 'string') return null;
  const link = value.trim();
  if (!/^happ:\/\/routing(?:\/|$)/i.test(link)) return null;
  if (/^happ:\/\/routing\/off\/?$/i.test(link)) return { action: 'off', profile: null };
  const match = /^happ:\/\/routing\/(onadd|add)\/(.+)$/i.exec(link);
  if (!match) return { action: 'invalid', profile: null };
  const payload = decodeRoutingPayload(match[2]);
  if (!payload) return { action: 'invalid', profile: null };
  let parsed;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return { action: 'invalid', profile: null };
  }
  return { action: match[1].toLowerCase(), profile: normalizeHappRoutingProfile(parsed) };
}

function isHappRoutingLine(line) {
  return /^happ:\/\/routing(?:\/|$)/i.test(String(line).trim());
}

function parseHappRoutingHeader(headers) {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return undefined;
  let raw;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === 'routing') { raw = value; break; }
  }
  if (raw === undefined || raw === null) return undefined;
  if (Array.isArray(raw)) raw = raw.at(-1);
  const directive = parseHappRoutingDirective(String(raw));
  if (!directive || directive.action === 'invalid') return undefined;
  return directive.action === 'off' ? null : directive.profile;
}

function routingProfileKey(profile) {
  if (!profile) return 'none';
  const sort = values => [...values].sort();
  return JSON.stringify({
    globalProxy: profile.globalProxy,
    domainStrategy: profile.domainStrategy,
    routeOrder: profile.routeOrder,
    directSites: sort(profile.directSites),
    directIp: sort(profile.directIp),
    proxySites: sort(profile.proxySites),
    proxyIp: sort(profile.proxyIp),
    blockSites: sort(profile.blockSites),
    blockIp: sort(profile.blockIp)
  });
}

function happProfileRouting(profile, { useBalancer = false } = {}) {
  const normalized = normalizeHappRoutingProfile(profile);
  if (!normalized) return null;
  const targets = {
    block: { outboundTag: 'block' },
    direct: { outboundTag: 'direct' },
    proxy: useBalancer ? { balancerTag: 'bal' } : { outboundTag: 'proxy' }
  };
  const fields = {
    block: ['blockSites', 'blockIp'],
    proxy: ['proxySites', 'proxyIp'],
    direct: ['directSites', 'directIp']
  };
  const rules = [];
  for (const category of normalized.routeOrder) {
    const [sitesField, ipField] = fields[category];
    if (normalized[sitesField].length) rules.push({ domain: normalized[sitesField], ...targets[category] });
    if (normalized[ipField].length) rules.push({ ip: normalized[ipField], ...targets[category] });
  }
  // Unmatched traffic uses the first outbound (proxy). A global-proxy config
  // in an auto-select profile also needs a catch-all to reach the balancer.
  if (!normalized.globalProxy) rules.push({ network: 'tcp,udp', outboundTag: 'direct' });
  else if (useBalancer) rules.push({ network: 'tcp,udp', balancerTag: 'bal' });
  return {
    domainMatcher: 'hybrid',
    domainStrategy: normalized.domainStrategy,
    rules
  };
}


const MANUAL_ROUTING_FIELDS = new Set([
  'domainMatcher', 'domainStrategy', 'rules'
]);
const MANUAL_RULE_FIELDS = new Set([
  'domain', 'ip', 'port', 'sourcePort', 'network', 'protocol',
  'source', 'inboundTag', 'user', 'outboundTag', 'balancerTag'
]);
function normalizeManualRouteList(value, label) {
  const list = typeof value === 'string' ? [value] : value;
  if (!Array.isArray(list) || !list.length || list.length > MAX_ROUTING_ENTRIES) {
    throw new Error(`${label}: ожидается непустой список строк (не более ${MAX_ROUTING_ENTRIES}).`);
  }
  const result = [];
  const seen = new Set();
  for (const item of list) {
    if (typeof item !== 'string') throw new Error(`${label}: все элементы должны быть строками.`);
    const text = item.trim();
    if (!text || text.length > MAX_ROUTING_ENTRY_LENGTH || /[\u0000-\u001f\u007f]/.test(text)) {
      throw new Error(`${label}: пустое или некорректное значение.`);
    }
    if (seen.has(text)) continue;
    seen.add(text);
    result.push(text);
  }
  return result;
}

function normalizeManualPort(value, label) {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535) return String(value);
  const compact = typeof value === 'string' ? value.trim().replace(/\s+/g, '') : '';
  if (/^\d+(?:[-,]\d+)*$/.test(compact)) {
    const valid = compact.split(',').every(part => {
      const [from, to] = part.split('-').map(Number);
      return from >= 1 && from <= 65535 && (to === undefined || (to >= from && to <= 65535));
    });
    if (valid) return compact;
  }
  throw new Error(`${label}: ожидается порт 1–65535, список или диапазон.`);
}

function normalizeManualRouteRule(rule, index) {
  const prefix = `Правило ${index + 1}`;
  if (!rule || typeof rule !== 'object' || Array.isArray(rule)) throw new Error(`${prefix}: ожидается JSON-объект.`);
  for (const key of Object.keys(rule)) {
    if (!MANUAL_RULE_FIELDS.has(key)) throw new Error(`${prefix}: неизвестное поле "${key}".`);
  }
  const normalized = {};
  for (const key of ['domain', 'ip', 'protocol', 'source', 'inboundTag', 'user']) {
    if (rule[key] !== undefined) normalized[key] = normalizeManualRouteList(rule[key], `${prefix}.${key}`);
  }
  for (const key of ['port', 'sourcePort']) {
    if (rule[key] !== undefined) normalized[key] = normalizeManualPort(rule[key], `${prefix}.${key}`);
  }
  if (rule.network !== undefined) {
    if (typeof rule.network !== 'string' || !/^(?:tcp|udp)(?:\s*,\s*(?:tcp|udp))?$/i.test(rule.network.trim())) {
      throw new Error(`${prefix}.network: допустимо tcp, udp или tcp,udp.`);
    }
    normalized.network = rule.network.trim().toLowerCase().replace(/\s+/g, '');
  }
  const hasOutbound = rule.outboundTag !== undefined;
  const hasBalancer = rule.balancerTag !== undefined;
  if (hasOutbound === hasBalancer) throw new Error(`${prefix}: укажите одно поле outboundTag или balancerTag.`);
  if (hasOutbound) {
    if (!['proxy', 'direct', 'block'].includes(rule.outboundTag)) {
      throw new Error(`${prefix}.outboundTag: допустимо proxy, direct или block.`);
    }
    normalized.outboundTag = rule.outboundTag;
  } else {
    if (rule.balancerTag !== 'bal') throw new Error(`${prefix}.balancerTag: допустимо только bal.`);
    normalized.balancerTag = rule.balancerTag;
  }
  return normalized;
}

// Global manual-server routing override edited in Settings. Accepts either
// the full Xray routing object or a bare array of routing rules.
function normalizeManualRoutingConfig(input) {
  const root = Array.isArray(input) ? { rules: input } : input;
  if (!root || typeof root !== 'object' || Array.isArray(root)) {
    throw new Error('Ожидается JSON-объект с полем rules или массив правил.');
  }
  for (const key of Object.keys(root)) {
    if (!MANUAL_ROUTING_FIELDS.has(key)) throw new Error(`Неизвестное поле маршрутизации: "${key}".`);
  }
  const domainMatcher = root.domainMatcher === undefined ? 'hybrid' : root.domainMatcher;
  if (!['hybrid', 'linear'].includes(domainMatcher)) throw new Error('domainMatcher: допустимо hybrid или linear.');
  const domainStrategy = root.domainStrategy === undefined ? 'IPIfNonMatch' : root.domainStrategy;
  if (!['AsIs', 'IPIfNonMatch', 'IPOnDemand'].includes(domainStrategy)) {
    throw new Error('domainStrategy: допустимо AsIs, IPIfNonMatch или IPOnDemand.');
  }
  if (!Array.isArray(root.rules) || !root.rules.length || root.rules.length > MAX_ROUTING_ENTRIES) {
    throw new Error(`rules: ожидается непустой массив правил (не более ${MAX_ROUTING_ENTRIES}).`);
  }
  return {
    domainMatcher,
    domainStrategy,
    rules: root.rules.map(normalizeManualRouteRule)
  };
}

function cloneManualRoutingRule(rule) {
  const copy = {};
  for (const [key, value] of Object.entries(rule)) copy[key] = Array.isArray(value) ? [...value] : value;
  return copy;
}

// Convert manual routing rules for single profiles or leastPing auto-select
// profiles. In auto-select profiles the "proxy" target becomes the balancer,
// and an explicit catch-all is added when the rules do not have one.
function manualProfileRouting(routing, { useBalancer = false } = {}) {
  const normalized = normalizeManualRoutingConfig(routing);
  const rules = normalized.rules.map(rule => {
    const copy = cloneManualRoutingRule(rule);
    if (useBalancer) {
      if (copy.outboundTag === 'proxy' || copy.balancerTag === 'bal') {
        delete copy.outboundTag;
        copy.balancerTag = 'bal';
      }
    } else if (copy.balancerTag === 'bal') {
      delete copy.balancerTag;
      copy.outboundTag = 'proxy';
    }
    return copy;
  });
  const isCatchAll = rule => ['domain', 'ip', 'port', 'sourcePort', 'protocol', 'source', 'inboundTag', 'user']
    .every(key => rule[key] === undefined) &&
    (rule.network === undefined || ['tcp,udp', 'udp,tcp'].includes(rule.network));
  if (useBalancer && !rules.some(isCatchAll)) {
    rules.push({ network: 'tcp,udp', balancerTag: 'bal' });
  }
  return { domainMatcher: normalized.domainMatcher, domainStrategy: normalized.domainStrategy, rules };
}

module.exports = {
  normalizeHappRoutingProfile,
  normalizeManualRoutingConfig,
  manualProfileRouting,
  parseHappRoutingDirective,
  parseHappRoutingHeader,
  isHappRoutingLine,
  routingProfileKey,
  happProfileRouting
};
