module.exports = {
  version: 21,
  up(db) {
    // How a manual server's credential is delivered:
    // 'original' — UUID/credential from the link is issued unchanged;
    // 'user_override' — each user gets their own UUID from user_servers.
    db.run(`ALTER TABLE servers ADD COLUMN credential_mode TEXT NOT NULL DEFAULT 'user_override'
      CHECK (credential_mode IN ('user_override', 'original'))`);
  }
};
