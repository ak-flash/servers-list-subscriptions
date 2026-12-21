function columns(db, table) {
  const result = db.exec(`PRAGMA table_info(${table})`);
  return result.length ? result[0].values.map(row => row[1]) : [];
}

function addColumn(db, table, name, definition) {
  if (!columns(db, table).includes(name)) db.run(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
}

module.exports = {
  version: 22,
  up(db) {
    addColumn(db, 'servers', 'sort_order', 'INTEGER NOT NULL DEFAULT 0');
    addColumn(db, 'user_servers', 'sort_order', 'INTEGER NOT NULL DEFAULT 0');

    // Preserve the historical dashboard order (newest first) for existing
    // installations. New servers keep the default 0 and therefore still appear
    // at the top until the administrator drags them into a different position.
    const servers = db.exec('SELECT id FROM servers ORDER BY created_at DESC, id DESC')[0]?.values || [];
    servers.forEach(([id], index) => db.run('UPDATE servers SET sort_order = ? WHERE id = ?', [index, id]));
  }
};
