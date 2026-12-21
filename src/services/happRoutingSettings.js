const db = require('../db/database');
const { normalizeManualRoutingConfig } = require('../utils/happRouting');

const KEY_HAPP_ROUTING = 'happ_routing_json';
const MAX_SETTING_BYTES = 256 * 1024;

function loadHappRoutingSetting() {
  const row = db.get('SELECT value FROM app_state WHERE key = ?', [KEY_HAPP_ROUTING]);
  if (!row?.value) return null;
  try {
    return normalizeManualRoutingConfig(JSON.parse(row.value));
  } catch {
    // Corrupt stored settings must not break subscription generation.
    return null;
  }
}

// undefined means the form did not include the field (keep existing value);
// an empty string clears the override and restores the built-in rules.
function parseHappRoutingSetting(value) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new Error('Маршрутизация Happ: ожидается JSON-текст.');
  const text = value.trim();
  if (!text) return null;
  if (Buffer.byteLength(text, 'utf8') > MAX_SETTING_BYTES) {
    throw new Error(`Маршрутизация Happ: JSON больше ${Math.round(MAX_SETTING_BYTES / 1024)} КБ.`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`Маршрутизация Happ: некорректный JSON (${error.message}).`);
  }
  return normalizeManualRoutingConfig(parsed);
}

module.exports = { KEY_HAPP_ROUTING, loadHappRoutingSetting, parseHappRoutingSetting };
