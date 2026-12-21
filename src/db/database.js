const connection = require('./connection');
const { getDb, saveDb } = connection;

// Existing traffic helpers always use the current connection (also after a failed disk write).
const db = {
  prepare: (...args) => getDb().prepare(...args),
  run: (...args) => getDb().run(...args)
};

function initDatabase(options = {}) {
  return connection.initDb({
    ...options,
    functions: {
      ...options.functions,
      contains_ci: (value, query) => String(value || '').toLowerCase().includes(String(query || '').toLowerCase())
    }
  });
}

// Traffic management functions
function getUserTraffic(userId, serverId = null) {
  let sql = `
    SELECT 
      COALESCE(SUM(upload_bytes), 0) as total_upload,
      COALESCE(SUM(download_bytes), 0) as total_download,
      COALESCE(SUM(total_bytes), 0) as total_traffic
    FROM user_traffic 
    WHERE user_id = ?
  `;
  let params = [userId];

  if (serverId) {
    sql += ' AND server_id = ?';
    params.push(serverId);
  }

  // Use local dbGet function
  const stmt = db.prepare(sql);
  stmt.bind(params);
  if (stmt.step()) {
    const row = stmt.getAsObject();
    stmt.free();
    return row;
  }
  stmt.free();
  return { total_upload: 0, total_download: 0, total_traffic: 0 };
}

function updateUserTraffic(userId, serverId, uploadBytes, downloadBytes) {
  const totalBytes = uploadBytes + downloadBytes;

  // Update current traffic record. A half-open range on recorded_at keeps the
  // composite (user_id, recorded_at) index usable, unlike date(recorded_at).
  const startOfDay = "date('now')";
  const nextDay = "date('now', '+1 day')";
  const existingStmt = db.prepare(
    `SELECT id FROM user_traffic WHERE user_id = ? AND server_id = ? AND recorded_at >= ${startOfDay} AND recorded_at < ${nextDay}`
  );
  existingStmt.bind([userId, serverId]);
  const existing = existingStmt.step() ? existingStmt.getAsObject() : null;
  existingStmt.free();

  if (existing) {
    const updateStmt = db.prepare(
      'UPDATE user_traffic SET upload_bytes = ?, download_bytes = ?, total_bytes = ?, recorded_at = datetime(\'now\') WHERE id = ?'
    );
    updateStmt.run([uploadBytes, downloadBytes, totalBytes, existing.id]);
    updateStmt.free();
  } else {
    const insertStmt = db.prepare(
      'INSERT INTO user_traffic (user_id, server_id, upload_bytes, download_bytes, total_bytes, recorded_at) VALUES (?, ?, ?, ?, ?, datetime(\'now\'))'
    );
    insertStmt.run([userId, serverId, uploadBytes, downloadBytes, totalBytes]);
    insertStmt.free();
  }

  // The coalesced scheduler in connection.js persists this write shortly.
}

function getTrafficSnapshots(userId, days = 30) {
  const stmt = db.prepare(
    'SELECT * FROM traffic_snapshots WHERE user_id = ? AND snapshot_date >= date(\'now\', ? || \' days\') ORDER BY snapshot_date DESC'
  );
  stmt.bind([userId, `-${days}`]);
  const rows = [];
  while (stmt.step()) {
    rows.push(stmt.getAsObject());
  }
  stmt.free();
  return rows;
}

function createTrafficSnapshot(userId, serverId) {
  const traffic = getUserTraffic(userId, serverId);
  const today = new Date().toISOString().split('T')[0];

  const stmt = db.prepare(
    'INSERT OR REPLACE INTO traffic_snapshots (user_id, server_id, upload_bytes, download_bytes, total_bytes, snapshot_date) VALUES (?, ?, ?, ?, ?, ?)'
  );
  stmt.run([userId, serverId, traffic.total_upload, traffic.total_download, traffic.total_traffic, today]);
  stmt.free();

  saveDb();
}

function resetAllTraffic() {
  db.run('DELETE FROM user_traffic');
  db.run('DELETE FROM server_traffic');
  db.run('DELETE FROM traffic_snapshots');
  saveDb();
}

function getPaginatedServers({ search = '', status = 'all', page = 1, perPage = 10 } = {}) {
  const clauses = [];
  const params = [];
  const query = String(search || '').trim();
  if (query) {
    clauses.push('(contains_ci(name, ?) OR contains_ci(link, ?))');
    params.push(query, query);
  }
  if (status === 'active' || status === 'inactive') {
    clauses.push('is_active = ?');
    params.push(status === 'active' ? 1 : 0);
  }
  const where = clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '';
  const total = connection.get(`SELECT COUNT(*) AS total FROM servers${where}`, params).total;
  const totalPages = Math.max(1, Math.ceil(total / perPage));
  const currentPage = Math.min(Math.max(Number.parseInt(page, 10) || 1, 1), totalPages);
  const rows = connection.all(`SELECT * FROM servers${where} ORDER BY sort_order ASC, created_at DESC, id DESC LIMIT ? OFFSET ?`,
    [...params, perPage, (currentPage - 1) * perPage]);
  return { rows, total, page: currentPage, perPage, totalPages };
}

function reorderServers(orderIds) {
  const current = connection.all('SELECT id FROM servers ORDER BY sort_order ASC, created_at DESC, id DESC').map(row => row.id);
  const existing = new Set(current);
  const requested = orderIds.filter(id => existing.has(id));
  if (!requested.length) return current;
  const requestedSet = new Set(requested);
  let cursor = 0;
  // Replace only the positions occupied by the submitted IDs. This makes the
  // endpoint work for both the complete list and a filtered/paginated page.
  const merged = current.map(id => requestedSet.has(id) ? requested[cursor++] : id);
  connection.transaction(() => {
    merged.forEach((id, index) => connection.run('UPDATE servers SET sort_order = ? WHERE id = ?', [index, id]));
  });
  return merged;
}

function getPaginatedUsers({ search = '', status = 'all', page = 1, perPage = 10, month = null } = {}) {
  const clauses = [];
  const params = [];
  const query = String(search || '').trim();
  if (query) {
    clauses.push('(contains_ci(u.username, ?) OR contains_ci(u.id, ?))');
    params.push(query, query);
  }
  if (status === 'active' || status === 'inactive') {
    clauses.push('u.is_active = ?');
    params.push(status === 'active' ? 1 : 0);
  }
  const where = clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '';
  const total = connection.get(`SELECT COUNT(*) AS total FROM users u${where}`, params).total;
  const totalPages = Math.max(1, Math.ceil(total / perPage));
  const currentPage = Math.min(Math.max(Number.parseInt(page, 10) || 1, 1), totalPages);
  const rows = connection.all(`SELECT u.*,
      COALESCE(ct.total_upload, 0) AS total_upload,
      COALESCE(ct.total_download, 0) AS total_download,
      COALESCE(ct.total_traffic, 0) AS total_traffic,
      COALESCE(mt.total_traffic, 0) AS monthly_traffic
    FROM users u
    LEFT JOIN (
      SELECT email, SUM(up_bytes) AS total_upload, SUM(down_bytes) AS total_download, SUM(total_bytes) AS total_traffic
      FROM threexui_client_traffic GROUP BY email
    ) ct ON ct.email = u.username
    LEFT JOIN (
      SELECT m.email, SUM(m.total_bytes) AS total_traffic
      FROM threexui_client_monthly_traffic m
      JOIN threexui_panels p ON p.id = m.panel_id
      WHERE p.is_active = 1 AND m.month = ?
      GROUP BY m.email
    ) mt ON mt.email = u.username
    ${where}
    ORDER BY u.created_at DESC, u.id DESC LIMIT ? OFFSET ?`,
    [month, ...params, perPage, (currentPage - 1) * perPage]);
  return { rows, total, page: currentPage, perPage, totalPages };
}

function getAllUsersTraffic(yearMonth = null) {
  const monthFilter = yearMonth ? 'AND strftime(\'%Y-%m\', ut.recorded_at) = ?' : '';
  const stmt = db.prepare(`
    SELECT
      u.id,
      u.username,
      COALESCE(SUM(ut.upload_bytes), 0) as total_upload,
      COALESCE(SUM(ut.download_bytes), 0) as total_download,
      COALESCE(SUM(ut.total_bytes), 0) as total_traffic,
      MAX(ut.recorded_at) as last_traffic_update
    FROM users u
    LEFT JOIN user_traffic ut ON u.id = ut.user_id ${monthFilter}
    GROUP BY u.id, u.username
    ORDER BY total_traffic DESC
  `);
  if (yearMonth) stmt.bind([yearMonth]);

  const rows = [];
  while (stmt.step()) {
    rows.push(stmt.getAsObject());
  }
  stmt.free();
  return rows;
}

function getUserServerUuid(userId, serverId) {
  const stmt = db.prepare('SELECT uuid FROM user_servers WHERE user_id = ? AND server_id = ?');
  stmt.bind([userId, serverId]);
  let result = null;
  if (stmt.step()) {
    result = stmt.getAsObject().uuid;
  }
  stmt.free();
  return result;
}

function getUserServersWithUuid(userId) {
  const stmt = db.prepare(`
    SELECT s.*, us.uuid as user_server_uuid, us.sort_order as user_server_sort_order,
      COALESCE(st.upload_bytes, 0) as total_upload,
      COALESCE(st.download_bytes, 0) as total_download,
      COALESCE(st.total_bytes, 0) as total_traffic
    FROM servers s
    INNER JOIN user_servers us ON s.id = us.server_id
    LEFT JOIN server_traffic st ON st.id = (
      SELECT latest.id FROM server_traffic latest
      WHERE latest.server_id = s.id
      ORDER BY latest.recorded_at DESC, latest.id DESC LIMIT 1
    )
    WHERE us.user_id = ? AND s.is_active = 1
    ORDER BY us.sort_order ASC, s.sort_order ASC, s.id ASC
  `);
  stmt.bind([userId]);
  const rows = [];
  while (stmt.step()) {
    rows.push(stmt.getAsObject());
  }
  stmt.free();
  return rows;
}

function getUserServerAssignments(userId) {
  const stmt = db.prepare('SELECT server_id, uuid, sort_order FROM user_servers WHERE user_id = ?');
  stmt.bind([userId]);
  const rows = [];
  while (stmt.step()) {
    const obj = stmt.getAsObject();
    rows.push({ server_id: obj.server_id, uuid: obj.uuid, sort_order: obj.sort_order });
  }
  stmt.free();
  return rows;
}

function getServersByTag(tag) {
  const stmt = db.prepare('SELECT * FROM servers WHERE tag = ?');
  stmt.bind([tag]);
  const rows = [];
  while (stmt.step()) {
    rows.push(stmt.getAsObject());
  }
  stmt.free();
  return rows;
}

function syncServerTraffic(serverId, uploadBytes, downloadBytes) {
  const today = new Date().toISOString().split('T')[0];
  const up = normalizeTrafficValue(uploadBytes);
  const down = normalizeTrafficValue(downloadBytes);

  const existingStmt = db.prepare(
    "SELECT id FROM server_traffic WHERE server_id = ? AND recorded_at >= date('now') AND recorded_at < date('now', '+1 day')"
  );
  existingStmt.bind([serverId]);
  const existing = existingStmt.step() ? existingStmt.getAsObject() : null;
  existingStmt.free();

  if (existing) {
    const updateStmt = db.prepare(
      "UPDATE server_traffic SET upload_bytes = ?, download_bytes = ?, total_bytes = ?, recorded_at = datetime('now') WHERE id = ?"
    );
    updateStmt.run([up, down, up + down, existing.id]);
    updateStmt.free();
  } else {
    const insertStmt = db.prepare(
      "INSERT INTO server_traffic (server_id, upload_bytes, download_bytes, total_bytes, recorded_at) VALUES (?, ?, ?, ?, datetime('now'))"
    );
    insertStmt.run([serverId, up, down, up + down]);
    insertStmt.free();
  }
  // Persisted by the coalesced save scheduler in connection.js.
}

function updateServerTraffic(serverId, uploadBytes, downloadBytes) {
  const existingStmt = db.prepare(
    "SELECT id, upload_bytes, download_bytes FROM server_traffic WHERE server_id = ? AND recorded_at >= date('now') AND recorded_at < date('now', '+1 day')"
  );
  existingStmt.bind([serverId]);
  const existing = existingStmt.step() ? existingStmt.getAsObject() : null;
  existingStmt.free();

  if (existing) {
    const newUpload = existing.upload_bytes + uploadBytes;
    const newDownload = existing.download_bytes + downloadBytes;
    const newTotal = newUpload + newDownload;
    const updateStmt = db.prepare(
      "UPDATE server_traffic SET upload_bytes = ?, download_bytes = ?, total_bytes = ?, recorded_at = datetime('now') WHERE id = ?"
    );
    updateStmt.run([newUpload, newDownload, newTotal, existing.id]);
    updateStmt.free();
  } else {
    const insertStmt = db.prepare(
      "INSERT INTO server_traffic (server_id, upload_bytes, download_bytes, total_bytes, recorded_at) VALUES (?, ?, ?, ?, datetime('now'))"
    );
    insertStmt.run([serverId, uploadBytes, downloadBytes, uploadBytes + downloadBytes]);
    insertStmt.free();
  }
  // Persisted by the coalesced save scheduler in connection.js.
}

function getServerTraffic(serverId) {
  const stmt = db.prepare(`
    SELECT
      COALESCE(SUM(upload_bytes), 0) as total_upload,
      COALESCE(SUM(download_bytes), 0) as total_download,
      COALESCE(SUM(total_bytes), 0) as total_traffic
    FROM server_traffic
    WHERE server_id = ?
  `);
  stmt.bind([serverId]);
  let result = { total_upload: 0, total_download: 0, total_traffic: 0 };
  if (stmt.step()) {
    result = stmt.getAsObject();
  }
  stmt.free();
  return result;
}

function getAllServersTraffic() {
  const stmt = db.prepare(`
    SELECT
      s.id,
      s.name,
      s.tag,
      COALESCE(SUM(st.upload_bytes), 0) as total_upload,
      COALESCE(SUM(st.download_bytes), 0) as total_download,
      COALESCE(SUM(st.total_bytes), 0) as total_traffic
    FROM servers s
    LEFT JOIN server_traffic st ON s.id = st.server_id
    GROUP BY s.id, s.name, s.tag
    ORDER BY total_traffic DESC
  `);
  const rows = [];
  while (stmt.step()) {
    rows.push(stmt.getAsObject());
  }
  stmt.free();
  return rows;
}

function getAvailableMonths() {
  const stmt = db.prepare(`
    SELECT DISTINCT strftime('%Y-%m', recorded_at) as month
    FROM server_traffic
    WHERE recorded_at IS NOT NULL
    ORDER BY month DESC
    LIMIT 12
  `);
  const rows = [];
  while (stmt.step()) {
    rows.push(stmt.getAsObject().month);
  }
  stmt.free();
  return rows;
}

function getServersTrafficByMonth(yearMonth) {
  const stmt = db.prepare(`
    SELECT
      s.id,
      s.name,
      s.tag,
      COALESCE(SUM(st.upload_bytes), 0) as total_upload,
      COALESCE(SUM(st.download_bytes), 0) as total_download,
      COALESCE(SUM(st.total_bytes), 0) as total_traffic
    FROM servers s
    LEFT JOIN server_traffic st ON s.id = st.server_id
      AND strftime('%Y-%m', st.recorded_at) = ?
    GROUP BY s.id, s.name, s.tag
    ORDER BY total_traffic DESC
  `);
  stmt.bind([yearMonth]);
  const rows = [];
  while (stmt.step()) {
    rows.push(stmt.getAsObject());
  }
  stmt.free();
  return rows;
}

function normalizeTrafficValue(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return 0;
  return Math.trunc(number);
}

function upsertThreeXuiClientTraffic(panelId, email, upBytes, downBytes, totalBytes = null, updatedAt = null) {
  const up = normalizeTrafficValue(upBytes);
  const down = normalizeTrafficValue(downBytes);
  const total = totalBytes === null || totalBytes === undefined ? up + down : normalizeTrafficValue(totalBytes);
  const stmt = db.prepare(`INSERT INTO threexui_client_traffic (panel_id, email, up_bytes, down_bytes, total_bytes, updated_at)
    VALUES (?, ?, ?, ?, ?, COALESCE(?, datetime('now')))
    ON CONFLICT(panel_id, email) DO UPDATE SET
      up_bytes = excluded.up_bytes,
      down_bytes = excluded.down_bytes,
      total_bytes = excluded.total_bytes,
      updated_at = excluded.updated_at`);
  stmt.run([panelId, email, up, down, total, updatedAt]);
  stmt.free();
}

function upsertThreeXuiInboundTraffic(panelId, inbound) {
  const inboundId = Number.parseInt(inbound.id, 10);
  if (!Number.isInteger(inboundId) || inboundId < 0) return;
  const up = normalizeTrafficValue(inbound.up);
  const down = normalizeTrafficValue(inbound.down);
  const stmt = db.prepare(`INSERT INTO threexui_inbounds (id, panel_id, inbound_id, remark, tag, protocol, port, up_bytes, down_bytes, total_bytes, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(panel_id, inbound_id) DO UPDATE SET
      remark = excluded.remark,
      tag = excluded.tag,
      protocol = excluded.protocol,
      port = excluded.port,
      up_bytes = excluded.up_bytes,
      down_bytes = excluded.down_bytes,
      total_bytes = excluded.total_bytes,
      updated_at = excluded.updated_at`);
  stmt.run([`${panelId}:${inboundId}`, panelId, inboundId, inbound.remark || null, inbound.tag || null,
    inbound.protocol || null, Number.parseInt(inbound.port, 10) || null, up, down, normalizeTrafficValue(inbound.total ?? up + down)]);
  stmt.free();
}

function getThreeXuiClientTraffic(email) {
  const row = connection.get(`SELECT COALESCE(SUM(up_bytes), 0) as total_upload, COALESCE(SUM(down_bytes), 0) as total_download,
    COALESCE(SUM(total_bytes), 0) as total_traffic, MAX(updated_at) as updated_at
    FROM threexui_client_traffic WHERE email = ?`, [email]);
  return row || { total_upload: 0, total_download: 0, total_traffic: 0, updated_at: null };
}

function getThreeXuiClientsTraffic() {
  return connection.all(`SELECT email, COALESCE(SUM(up_bytes), 0) as total_upload, COALESCE(SUM(down_bytes), 0) as total_download,
    COALESCE(SUM(total_bytes), 0) as total_traffic, MAX(updated_at) as updated_at
    FROM threexui_client_traffic GROUP BY email ORDER BY total_traffic DESC`);
}

function getThreeXuiInboundTraffic() {
  return connection.all(`SELECT i.*, p.name as panel_name
    FROM threexui_inbounds i
    JOIN threexui_panels p ON p.id = i.panel_id
    WHERE p.is_active = 1
    ORDER BY i.total_bytes DESC, i.remark, i.id`);
}

function applyMonthlyTrafficDelta(table, keySql, keyParams, month, upBytes, downBytes, totalBytes) {
  const up = normalizeTrafficValue(upBytes);
  const down = normalizeTrafficValue(downBytes);
  const total = normalizeTrafficValue(totalBytes);
  const previous = connection.get(`SELECT last_up_bytes, last_down_bytes, last_total_bytes
    FROM ${table} WHERE ${keySql} AND month < ? ORDER BY month DESC LIMIT 1`, [...keyParams, month]);
  const existing = connection.get(`SELECT up_bytes, down_bytes, last_up_bytes, last_down_bytes
    FROM ${table} WHERE ${keySql} AND month = ?`, [...keyParams, month]);
  if (!existing) {
    const baseline = previous
      ? { up: previous.last_up_bytes, down: previous.last_down_bytes }
      : { up: 0, down: 0 };
    const monthUp = up >= baseline.up ? up - baseline.up : up;
    const monthDown = down >= baseline.down ? down - baseline.down : down;
    connection.run(`INSERT INTO ${table} (${keySql.replace(/ = \?/g, '').replace(/ AND /g, ', ')}, month, up_bytes, down_bytes, total_bytes, last_up_bytes, last_down_bytes, last_total_bytes, updated_at)
      VALUES (${keyParams.map(() => '?').join(', ')}, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`,
    [...keyParams, month, monthUp, monthDown, monthUp + monthDown, up, down, total]);
    return;
  }
  const deltaUp = up >= existing.last_up_bytes ? up - existing.last_up_bytes : up;
  const deltaDown = down >= existing.last_down_bytes ? down - existing.last_down_bytes : down;
  connection.run(`UPDATE ${table} SET
    up_bytes = up_bytes + ?, down_bytes = down_bytes + ?, total_bytes = total_bytes + ?,
    last_up_bytes = ?, last_down_bytes = ?, last_total_bytes = ?, updated_at = datetime('now')
    WHERE ${keySql} AND month = ?`,
  [deltaUp, deltaDown, deltaUp + deltaDown, up, down, total, ...keyParams, month]);
}

function upsertThreeXuiClientMonthlyTraffic(panelId, email, month, upBytes, downBytes, totalBytes) {
  if (!email || !/^\d{4}-\d{2}$/.test(month)) return;
  applyMonthlyTrafficDelta('threexui_client_monthly_traffic', 'panel_id = ? AND email = ?', [panelId, email], month, upBytes, downBytes, totalBytes);
}

function upsertThreeXuiInboundMonthlyTraffic(panelId, inboundId, month, upBytes, downBytes, totalBytes) {
  const id = Number.parseInt(inboundId, 10);
  if (!Number.isInteger(id) || id < 0 || !/^\d{4}-\d{2}$/.test(month)) return;
  applyMonthlyTrafficDelta('threexui_inbound_monthly_traffic', 'panel_id = ? AND inbound_id = ?', [panelId, id], month, upBytes, downBytes, totalBytes);
}

function getThreeXuiClientMonthlyTraffic(month = null) {
  const params = month ? [month] : [];
  const filter = month ? ' AND m.month = ?' : '';
  return connection.all(`SELECT m.panel_id, p.name as panel_name, m.email,
      m.up_bytes, m.down_bytes, m.total_bytes, m.month, m.updated_at
    FROM threexui_client_monthly_traffic m
    JOIN threexui_panels p ON p.id = m.panel_id
    WHERE p.is_active = 1${filter}
    ORDER BY m.total_bytes DESC, p.name, m.email`, params);
}

function getThreeXuiInboundMonthlyTraffic(month = null) {
  const params = month ? [month] : [];
  const filter = month ? ' AND m.month = ?' : '';
  return connection.all(`SELECT m.panel_id, p.name as panel_name, m.inbound_id,
      COALESCE(i.remark, m.inbound_id) as remark, COALESCE(i.tag, '') as tag,
      COALESCE(i.protocol, '') as protocol, COALESCE(i.port, 0) as port,
      m.up_bytes, m.down_bytes, m.total_bytes, m.month, m.updated_at
    FROM threexui_inbound_monthly_traffic m
    JOIN threexui_panels p ON p.id = m.panel_id
    LEFT JOIN threexui_inbounds i ON i.panel_id = m.panel_id AND i.inbound_id = m.inbound_id
    WHERE p.is_active = 1${filter}
    ORDER BY m.total_bytes DESC, p.name, m.inbound_id`, params);
}

function getThreeXuiInboundTrafficTotals(month = null) {
  if (month) return connection.get(`SELECT COALESCE(SUM(up_bytes), 0) as total_upload, COALESCE(SUM(down_bytes), 0) as total_download,
    COALESCE(SUM(up_bytes + down_bytes), 0) as total_traffic FROM threexui_inbound_monthly_traffic m
    JOIN threexui_panels p ON p.id = m.panel_id WHERE p.is_active = 1 AND m.month = ?`, [month]);
  return connection.get(`SELECT COALESCE(SUM(up_bytes), 0) as total_upload, COALESCE(SUM(down_bytes), 0) as total_download,
    COALESCE(SUM(up_bytes + down_bytes), 0) as total_traffic
    FROM threexui_inbounds i JOIN threexui_panels p ON p.id = i.panel_id WHERE p.is_active = 1`);
}

function upsertThreeXuiInboundClientTraffic(panelId, inboundId, email, upBytes, downBytes, totalBytes = null, updatedAt = null) {
  const id = Number.parseInt(inboundId, 10);
  if (!Number.isInteger(id) || id < 0) return;
  const up = normalizeTrafficValue(upBytes);
  const down = normalizeTrafficValue(downBytes);
  const total = totalBytes === null || totalBytes === undefined ? up + down : normalizeTrafficValue(totalBytes);
  const stmt = db.prepare(`INSERT INTO threexui_inbound_client_traffic (panel_id, inbound_id, email, up_bytes, down_bytes, total_bytes, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')))
    ON CONFLICT(panel_id, inbound_id, email) DO UPDATE SET
      up_bytes = excluded.up_bytes,
      down_bytes = excluded.down_bytes,
      total_bytes = excluded.total_bytes,
      updated_at = excluded.updated_at`);
  stmt.run([panelId, id, email, up, down, total, updatedAt]);
  stmt.free();
}

function getThreeXuiInboundClientTraffic() {
  return connection.all(`SELECT
      t.panel_id,
      p.name as panel_name,
      t.inbound_id,
      COALESCE(i.remark, t.inbound_id) as remark,
      COALESCE(i.tag, '') as tag,
      COALESCE(i.protocol, '') as protocol,
      COALESCE(i.port, 0) as port,
      t.email,
      t.up_bytes,
      t.down_bytes,
      t.total_bytes,
      t.updated_at
    FROM threexui_inbound_client_traffic t
    JOIN threexui_panels p ON p.id = t.panel_id
    LEFT JOIN threexui_inbounds i ON i.panel_id = t.panel_id AND i.inbound_id = t.inbound_id
    WHERE p.is_active = 1
    ORDER BY t.total_bytes DESC, p.name, t.inbound_id, t.email`);
}

function getThreeXuiUsersTraffic() {
  return connection.all(`SELECT
      t.panel_id,
      p.name as panel_name,
      t.email,
      u.id as user_id,
      COALESCE(u.username, t.email) as username,
      t.up_bytes,
      t.down_bytes,
      t.total_bytes,
      t.updated_at
    FROM threexui_client_traffic t
    JOIN threexui_panels p ON p.id = t.panel_id
    LEFT JOIN users u ON u.username = t.email
    WHERE p.is_active = 1
    ORDER BY t.total_bytes DESC, p.name, t.email`);
}

module.exports = {
  ...connection,
  initDb: initDatabase,
  getUserTraffic,
  updateUserTraffic,
  getTrafficSnapshots,
  createTrafficSnapshot,
  getPaginatedServers,
  reorderServers,
  getPaginatedUsers,
  getAllUsersTraffic,
  getUserServerUuid,
  getUserServersWithUuid,
  getUserServerAssignments,
  getServersByTag,
  updateServerTraffic,
  syncServerTraffic,
  getServerTraffic,
  getAllServersTraffic,
  getAvailableMonths,
  getServersTrafficByMonth,
  upsertThreeXuiClientTraffic,
  upsertThreeXuiInboundTraffic,
  getThreeXuiClientTraffic,
  getThreeXuiClientsTraffic,
  getThreeXuiInboundTraffic,
  getThreeXuiInboundTrafficTotals,
  upsertThreeXuiClientMonthlyTraffic,
  getThreeXuiClientMonthlyTraffic,
  upsertThreeXuiInboundMonthlyTraffic,
  getThreeXuiInboundMonthlyTraffic,
  upsertThreeXuiInboundClientTraffic,
  getThreeXuiInboundClientTraffic,
  getThreeXuiUsersTraffic,
  resetAllTraffic
};
