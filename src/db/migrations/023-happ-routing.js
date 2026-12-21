module.exports = {
  version: 23,
  up(db) {
    function addColumn(table, name, definition) {
      const info = db.exec(`PRAGMA table_info(${table})`);
      const columns = info.length ? info[0].values.map(row => row[1]) : [];
      if (!columns.includes(name)) db.run(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
    }
    // Manual servers let admins choose whether Happ JSON profiles include the
    // built-in split-routing rules. Subscription sources carry their own
    // normalized Happ routing profile extracted from the subscription.
    addColumn('servers', 'routing_enabled', 'INTEGER NOT NULL DEFAULT 1 CHECK (routing_enabled IN (0, 1))');
    addColumn('subscription_sources', 'routing_json', 'TEXT');
  }
};
