const crypto = require('crypto');
const db = require('../db/database');
const { SubscriptionError } = require('../utils/subscriptionErrors');

function ids(value) {
  const result = value === undefined || value === '' ? [] : typeof value === 'string' ? [value] : value;
  if (!Array.isArray(result) || result.length > 1000 || result.some(id => typeof id !== 'string') || new Set(result).size !== result.length) {
    throw new SubscriptionError('validation', 'Выберите существующие серверы и источники без повторений.');
  }
  return result;
}

function fieldNumber(value, fallback, min, max, label) {
  if (value === undefined || value === '') return fallback;
  if (typeof value !== 'string' && typeof value !== 'number') throw new SubscriptionError('validation', `Проверьте поле «${label}».`);
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) throw new SubscriptionError('validation', `${label}: допустимо от ${min} до ${max}.`);
  return number;
}

function saveAssignments(userId, input, options = {}) {
  if (!db.get('SELECT id FROM users WHERE id = ?', [userId])) throw new SubscriptionError('not_found', 'Пользователь не найден.', 404);
  // Sources that the form does not render (for example disabled ones) cannot be
  // submitted, so their existing bindings must survive a save.
  const preserveSourceIds = new Set(Array.isArray(options.preserveSourceIds) ? options.preserveSourceIds : []);
  for (const field of ['uuids', 'source_limits', 'special_node_limits', 'max_latency', 'priorities']) {
    if (input[field] !== undefined && (!input[field] || typeof input[field] !== 'object' || Array.isArray(input[field]))) {
      throw new SubscriptionError('validation', 'Проверьте параметры назначений.');
    }
  }
  const serverIds = ids(input.servers);
  const sourceIds = ids(input.sources);
  const serverOrder = input.server_order === undefined ? null : ids(input.server_order);
  const orderMap = new Map((serverOrder || serverIds).map((id, index) => [id, index]));
  const existing = new Map(db.getUserServerAssignments(userId).map(row => [row.server_id, { uuid: row.uuid, sortOrder: row.sort_order }]));
  const submittedUuids = input.uuids || {};
  const manual = serverIds.map((id, index) => {
    const server = db.get('SELECT * FROM servers WHERE id = ? AND is_active = 1', [id]);
    if (!server) throw new SubscriptionError('validation', 'Один из выбранных серверов не найден или отключён. Обновите страницу.');
    const existingRow = existing.get(id);
    const existingUuid = existingRow?.uuid;
    const sortOrder = orderMap.has(id) ? orderMap.get(id) : index;
    // Servers in original mode always issue the link's own credential, so a
    // per-user UUID is kept only as a dormant value for a possible mode switch.
    if (server.credential_mode === 'original') {
      return { id, uuid: existingUuid || crypto.randomUUID(), sortOrder };
    }
    const requested = submittedUuids[id];
    if (requested !== undefined && typeof requested !== 'string') throw new SubscriptionError('validation', 'Проверьте UUID сервера.');
    const entered = typeof requested === 'string' ? requested.trim() : '';
    const uuid = entered || existingUuid || crypto.randomUUID();
    if (uuid.length > 256 || /[\r\n\u0000]/.test(uuid) || /[@\s]/.test(uuid)) {
      throw new SubscriptionError('validation', 'Укажите credential без пробелов и символов @.');
    }
    return { id, uuid, sortOrder };
  });
  const bindings = sourceIds.map(id => {
    if (!db.get('SELECT id FROM subscription_sources WHERE id = ?', [id])) throw new SubscriptionError('validation', 'Один из выбранных источников удалён. Обновите страницу.');
    return {
      id, limit: fieldNumber(input.source_limits?.[id], 10000, 1, 10000, 'Лимит узлов'),
      specialLimit: fieldNumber(input.special_node_limits?.[id], null, 0, 10000, 'Лимит особых узлов'),
      latency: fieldNumber(input.max_latency?.[id], null, 1, 60000, 'Максимальная задержка'),
      priority: fieldNumber(input.priorities?.[id], 0, 0, 1000, 'Приоритет')
    };
  });
  db.transaction(() => {
    for (const server of manual) {
      db.run(`INSERT INTO user_servers (user_id, server_id, uuid, sort_order) VALUES (?, ?, ?, ?)
        ON CONFLICT(user_id, server_id) DO UPDATE SET uuid = excluded.uuid, sort_order = excluded.sort_order`,
      [userId, server.id, server.uuid, server.sortOrder]);
    }
    for (const old of existing.keys()) if (!serverIds.includes(old)) db.run('DELETE FROM user_servers WHERE user_id = ? AND server_id = ?', [userId, old]);
    const now = Date.now();
    for (const binding of bindings) {
      db.run(`INSERT INTO user_subscription_sources (user_id, source_id, node_limit, special_node_limit, max_latency_ms, priority, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(user_id, source_id) DO UPDATE SET node_limit = excluded.node_limit,
        special_node_limit = excluded.special_node_limit, max_latency_ms = excluded.max_latency_ms,
        priority = excluded.priority, is_active = 1, updated_at = excluded.updated_at`,
      [userId, binding.id, binding.limit, binding.specialLimit, binding.latency, binding.priority, now, now]);
    }
    for (const old of db.all('SELECT source_id FROM user_subscription_sources WHERE user_id = ?', [userId])) {
      if (!sourceIds.includes(old.source_id) && !preserveSourceIds.has(old.source_id)) {
        db.run('DELETE FROM user_subscription_sources WHERE user_id = ? AND source_id = ?', [userId, old.source_id]);
      }
    }
  });
}

function assignSourceToAllUsers(sourceId, nodeLimit, specialNodeLimit) {
  if (!db.get('SELECT id FROM subscription_sources WHERE id = ?', [sourceId])) throw new SubscriptionError('not_found', 'Источник не найден.', 404);
  const limit = fieldNumber(nodeLimit, null, 1, 10000, 'Количество узлов');
  if (limit === null) throw new SubscriptionError('validation', 'Укажите количество узлов.');
  const specialLimit = fieldNumber(specialNodeLimit, null, 0, 10000, 'Количество особых узлов');
  const now = Date.now();
  db.transaction(() => {
    for (const user of db.all('SELECT id FROM users')) {
      db.run(`INSERT INTO user_subscription_sources (user_id, source_id, node_limit, special_node_limit, max_latency_ms, priority, created_at, updated_at)
        VALUES (?, ?, ?, ?, NULL, 0, ?, ?) ON CONFLICT(user_id, source_id) DO UPDATE SET node_limit = excluded.node_limit,
        special_node_limit = excluded.special_node_limit, is_active = 1, updated_at = excluded.updated_at`,
      [user.id, sourceId, limit, specialLimit, now, now]);
    }
  });
  return db.get('SELECT count(*) AS n FROM user_subscription_sources WHERE source_id = ?', [sourceId]).n;
}

function assignServerToAllUsers(serverId) {
  if (!db.get('SELECT id FROM servers WHERE id = ?', [serverId])) throw new SubscriptionError('not_found', 'Сервер не найден.', 404);
  const assigned = new Set(db.all('SELECT user_id FROM user_servers WHERE server_id = ?', [serverId]).map(row => row.user_id));
  const users = db.all('SELECT id FROM users');
  db.transaction(() => {
    for (const user of users) {
      if (assigned.has(user.id)) continue;
      const nextOrder = db.get('SELECT COALESCE(MAX(sort_order), -1) + 1 AS next_order FROM user_servers WHERE user_id = ?', [user.id]).next_order;
      db.run('INSERT INTO user_servers (user_id, server_id, uuid, sort_order) VALUES (?, ?, ?, ?)', [user.id, serverId, crypto.randomUUID(), nextOrder]);
    }
  });
  return users.length;
}

function deleteUser(userId) {
  db.transaction(() => {
    db.run('DELETE FROM user_servers WHERE user_id = ?', [userId]);
    db.run('DELETE FROM subscription_requests WHERE user_id = ?', [userId]);
    db.run('DELETE FROM user_traffic WHERE user_id = ?', [userId]);
    db.run('DELETE FROM traffic_snapshots WHERE user_id = ?', [userId]);
    db.run('DELETE FROM users WHERE id = ?', [userId]);
  });
}

function deleteServer(serverId) {
  db.transaction(() => {
    db.run('DELETE FROM user_servers WHERE server_id = ?', [serverId]);
    db.run('DELETE FROM user_traffic WHERE server_id = ?', [serverId]);
    db.run('DELETE FROM traffic_snapshots WHERE server_id = ?', [serverId]);
    db.run('DELETE FROM server_traffic WHERE server_id = ?', [serverId]);
    db.run('DELETE FROM servers WHERE id = ?', [serverId]);
  });
}

module.exports = { saveAssignments, assignSourceToAllUsers, assignServerToAllUsers, deleteUser, deleteServer };
