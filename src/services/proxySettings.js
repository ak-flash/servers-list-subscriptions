const { parseHttpProxy, probeProfileVersion, snapshotProbeConfig } = require('../config/subscriptions');
const db = require('../db/database');
const { KEY_HAPP_ROUTING } = require('./happRoutingSettings');

const KEY_PROXY = 'probe_http_proxy';
const KEY_MODE = 'probe_http_proxy_mode';
const KEY_CHECK_INTERVAL = 'probe_check_interval_seconds';
const KEY_HAPP_UPDATE_INTERVAL = 'happ_profile_update_interval_hours';
const HAPP_UPDATE_MIN_HOURS = 0;
const HAPP_UPDATE_MAX_HOURS = 730;
const HEALTHY_TTL_BUFFER_MS = 900000;
const EDITABLE_SETTINGS = [
  ['sourceTimeoutSeconds', 'source_timeout_seconds', 1, 120, 'Таймаут загрузки источника'],
  ['readyTimeoutSeconds', 'probe_ready_timeout_seconds', 1, 30, 'Таймаут запуска Xray'],
  ['attemptTimeoutSeconds', 'probe_attempt_timeout_seconds', 1, 30, 'Таймаут попытки VPN-проверки'],
  ['probeConcurrency', 'probe_concurrency', 1, 64, 'Параллельные VPN-проверки'],
  ['syncConcurrency', 'source_sync_concurrency', 1, 8, 'Параллельные загрузки источников'],
  ['maxQueued', 'probe_max_queued', 1, 20000, 'Максимум задач в очереди'],
  ['historyDays', 'probe_history_days', 1, 365, 'Срок хранения статистики подписок, дней']
];

function parseInteger(value, min, max, label) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) throw new Error(`${label}: допустимо ${min}–${max}`);
  return number;
}

function parseSeconds(value, fallback, min, max, label) {
  return parseInteger(value, min, max, `${label} секунд`);
}

function parseStoredProxy(row) {
  if (!row?.value) return null;
  try {
    const parsed = JSON.parse(row.value);
    if (!parsed || !['http', 'https'].includes(parsed.protocol)) return null;
    const auth = parsed.user ? `${encodeURIComponent(parsed.user)}${parsed.pass ? ':' + encodeURIComponent(parsed.pass) : ''}@` : '';
    return parseHttpProxy(`${parsed.protocol}://${auth}${parsed.address}:${parsed.port}`);
  } catch { return null; }
}

function loadSettings(config = {}) {
  const proxyRow = db.get('SELECT value FROM app_state WHERE key = ?', [KEY_PROXY]);
  const modeRow = db.get('SELECT value FROM app_state WHERE key = ?', [KEY_MODE]);
  const checkIntervalRow = db.get('SELECT value FROM app_state WHERE key = ?', [KEY_CHECK_INTERVAL]);
  const happUpdateRow = db.get('SELECT value FROM app_state WHERE key = ?', [KEY_HAPP_UPDATE_INTERVAL]);
  const settingRows = db.all(`SELECT key, value FROM app_state WHERE key IN (${EDITABLE_SETTINGS.map(() => '?').join(',')})`, EDITABLE_SETTINGS.map(([, key]) => key));
  const storedValues = new Map(settingRows.map(row => [row.key, Number(row.value)]));
  const proxy = parseStoredProxy(proxyRow);
  const mode = ['disabled', 'extra', 'only'].includes(modeRow?.value) ? modeRow.value : undefined;
  const checkIntervalSeconds = checkIntervalRow ? parseSeconds(checkIntervalRow.value, config.checkIntervalMs / 1000, 300, 86400, 'Интервал VPN-проверки') : undefined;
  const happUpdateIntervalHours = happUpdateRow
    ? parseInteger(happUpdateRow.value, HAPP_UPDATE_MIN_HOURS, HAPP_UPDATE_MAX_HOURS, 'Интервал автообновления Happ (0 — настраивает пользователь)')
    : undefined;
  const defaults = {
    sourceTimeoutSeconds: config.sourceTimeoutMs === undefined ? undefined : config.sourceTimeoutMs / 1000,
    readyTimeoutSeconds: config.readyTimeoutMs === undefined ? undefined : config.readyTimeoutMs / 1000,
    attemptTimeoutSeconds: config.attemptTimeoutMs === undefined ? undefined : config.attemptTimeoutMs / 1000,
    probeConcurrency: config.concurrency,
    syncConcurrency: config.syncConcurrency,
    maxQueued: config.maxQueued,
    historyDays: config.historyDays
  };
  const values = {};
  for (const [property, key, min, max, label] of EDITABLE_SETTINGS) {
    const row = storedValues.get(key);
    values[property] = row === undefined ? defaults[property] : parseInteger(row, min, max, label);
  }
  if (!proxyRow && !modeRow && !checkIntervalRow && !happUpdateRow && !settingRows.length) {
    return { proxy: undefined, mode: undefined, checkIntervalSeconds: undefined, happUpdateIntervalHours, ...values };
  }
  if (!proxy && mode === 'only') return { proxy: null, mode: 'extra', checkIntervalSeconds, happUpdateIntervalHours, ...values };
  return { proxy, mode, checkIntervalSeconds, happUpdateIntervalHours, ...values };
}

function saveSettings(values, config = {}) {
  const { proxyUrl, mode, checkIntervalSeconds, happRouting, happUpdateIntervalHours } = values;
  const proxy = parseHttpProxy(proxyUrl || '');
  const proxyMode = ['disabled', 'extra', 'only'].includes(mode) ? mode : 'extra';
  const checkSeconds = parseSeconds(checkIntervalSeconds ?? config.checkIntervalMs / 1000 ?? 300, 300, 300, 86400, 'Интервал VPN-проверки');
  const happUpdateHours = parseInteger(happUpdateIntervalHours ?? config.profileUpdateHours ?? 1,
    HAPP_UPDATE_MIN_HOURS, HAPP_UPDATE_MAX_HOURS, 'Интервал автообновления Happ (0 — настраивает пользователь)');
  const parsed = {};
  const defaults = {
    sourceTimeoutSeconds: config.sourceTimeoutMs / 1000,
    readyTimeoutSeconds: config.readyTimeoutMs / 1000,
    attemptTimeoutSeconds: config.attemptTimeoutMs / 1000,
    probeConcurrency: config.concurrency,
    syncConcurrency: config.syncConcurrency,
    maxQueued: config.maxQueued,
    historyDays: config.historyDays
  };
  for (const [property, , min, max, label] of EDITABLE_SETTINGS) parsed[property] = parseInteger(values[property] ?? defaults[property], min, max, label);
  if (!proxy && proxyMode === 'only') throw new Error('PROBE_HTTP_PROXY_MODE=only требует заданный PROBE_HTTP_PROXY');
  // Validate the complete candidate before any durable write. Legacy explicit
  // deadlines are retained as hard limits, not expanded to the estimated plan.
  require('../utils/probeBudget').probeBudget({ ...config,
    readyTimeoutMs: parsed.readyTimeoutSeconds * 1000,
    attemptTimeoutMs: parsed.attemptTimeoutSeconds * 1000,
    httpProxy: proxy, httpProxyMode: proxyMode });
  db.transaction(() => {
    db.run('INSERT INTO app_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [KEY_PROXY, proxy ? JSON.stringify(proxy) : '']);
    db.run('INSERT INTO app_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [KEY_MODE, proxyMode]);
    db.run('INSERT INTO app_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [KEY_CHECK_INTERVAL, String(checkSeconds)]);
    db.run('INSERT INTO app_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [KEY_HAPP_UPDATE_INTERVAL, String(happUpdateHours)]);
    for (const [property, key] of EDITABLE_SETTINGS) db.run('INSERT INTO app_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [key, String(parsed[property])]);
    if (happRouting !== undefined) {
      if (happRouting === null) db.run('DELETE FROM app_state WHERE key = ?', [KEY_HAPP_ROUTING]);
      else db.run('INSERT INTO app_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [KEY_HAPP_ROUTING, JSON.stringify(happRouting)]);
    }
  });
  return { proxy, mode: proxyMode, checkIntervalSeconds: checkSeconds, happUpdateIntervalHours: happUpdateHours, ...parsed };
}

function effectiveHttpProxy(envProxy, envMode, config = {}) {
  const stored = loadSettings(config);
  const proxy = stored.proxy === undefined ? envProxy : stored.proxy;
  const mode = stored.mode === undefined ? envMode : stored.mode;
  const result = { proxy, mode, checkIntervalSeconds: stored.checkIntervalSeconds,
    happUpdateIntervalHours: stored.happUpdateIntervalHours };
  if (!proxy && mode === 'only') return { ...result, proxy: null, mode: 'extra' };
  return result;
}

function applySettingsToConfig(config) {
  const stored = loadSettings(config);
  const next = { ...config };
  if (stored.checkIntervalSeconds !== undefined) next.checkIntervalMs = stored.checkIntervalSeconds * 1000;
  if (stored.happUpdateIntervalHours !== undefined) next.profileUpdateHours = stored.happUpdateIntervalHours;
  next.healthyTtlMs = next.checkIntervalMs + HEALTHY_TTL_BUFFER_MS;
  next.hardExpiryMs = next.healthyTtlMs * 2;
  for (const [property] of EDITABLE_SETTINGS) {
    if (stored[property] !== undefined) next[property] = stored[property];
  }
  next.sourceTimeoutSeconds ??= config.sourceTimeoutMs / 1000;
  next.readyTimeoutSeconds ??= config.readyTimeoutMs / 1000;
  next.attemptTimeoutSeconds ??= config.attemptTimeoutMs / 1000;
  next.probeConcurrency ??= config.concurrency;
  next.syncConcurrency ??= config.syncConcurrency;
  next.maxQueued ??= config.maxQueued;
  next.sourceTimeoutMs = next.sourceTimeoutSeconds * 1000;
  next.readyTimeoutMs = next.readyTimeoutSeconds * 1000;
  next.attemptTimeoutMs = next.attemptTimeoutSeconds * 1000;
  next.deadlineMs = require('../utils/probeBudget').probeBudget(next).deadlineMs;
  next.deadlineMode = config.deadlineMode || (config.deadlineMs == null ? 'auto' : 'explicit');
  next.concurrency = next.probeConcurrency;
  next.profileVersion = probeProfileVersion(next);
  return snapshotProbeConfig(next);
}

function applyProxyToConfig(config, { proxy, mode }) {
  const next = { ...config, httpProxy: proxy, httpProxyMode: mode };
  next.profileVersion = probeProfileVersion(next);
  return snapshotProbeConfig(next);
}

function proxyUrlForDisplay(proxy) {
  if (!proxy) return '';
  const auth = proxy.user ? `${encodeURIComponent(proxy.user)}${proxy.pass ? ':' + encodeURIComponent(proxy.pass) : ''}@` : '';
  return `${proxy.protocol}://${auth}${proxy.address}:${proxy.port}`;
}

module.exports = { loadSettings, saveSettings, effectiveHttpProxy, applySettingsToConfig, applyProxyToConfig, proxyUrlForDisplay,
  EDITABLE_SETTINGS, KEY_HAPP_UPDATE_INTERVAL, HAPP_UPDATE_MIN_HOURS, HAPP_UPDATE_MAX_HOURS };
