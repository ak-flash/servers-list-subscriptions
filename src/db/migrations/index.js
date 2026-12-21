const migrations = [require('./001-base'), require('./002-subscriptions'), require('./003-unlimited-source-nodes'), require('./004-app-state'), require('./005-password-change'), require('./006-proxy-probe'), require('./007-threexui'), require('./008-threexui-monthly'), require('./009-threexui-monthly-deltas'), require('./010-threexui-monthly-baseline'), require('./011-probe-address'), require('./012-background-jobs-deferred'), require('./013-proxy-checked-address'), require('./014-source-candidate'), require('./015-probe-score'), require('./016-probe-stability'), require('./017-special-node-limit'), require('./018-traffic-display'), require('./019-source-statistics'), require('./020-traffic-indexes'), require('./021-server-credential-mode'), require('./022-manual-server-order'), require('./023-happ-routing')];

module.exports = function migrate(db) {
  db.run('PRAGMA foreign_keys = OFF');
  db.run('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
  for (const migration of migrations) {
    if (db.exec(`SELECT version FROM schema_migrations WHERE version = ${migration.version}`).length) continue;
    db.run('BEGIN');
    try {
      migration.up(db);
      db.run('INSERT INTO schema_migrations VALUES (?, ?)', [migration.version, new Date().toISOString()]);
      db.run('COMMIT');
    } catch (error) {
      db.run('ROLLBACK');
      throw error;
    }
  }
  db.run('PRAGMA foreign_keys = ON');
};
