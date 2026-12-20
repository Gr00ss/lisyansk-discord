import { DatabaseSync } from 'node:sqlite';

export const DISCORD_AUDIT_TITLES = {
  approve_requested: 'Анкета одобрена',
  profile_uuid_changed: 'Изменён UUID в Minecrauth',
  staff_link_requested: 'Запрошена привязка администратора',
  suspend: 'Временный отзыв доступа',
  revoke: 'Доступ отозван',
  restore: 'Доступ восстановлен',
  ban: 'Бан проекта',
  unban: 'Бан снят',
  profile_purged: 'Заблокированный аккаунт удалён',
};

export class Store {
  constructor(path) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS links (
        discord_id TEXT PRIMARY KEY,
        account_id TEXT UNIQUE,
        provision_password TEXT,
        setup_account_updated_at TEXT,
        player_uuid TEXT NOT NULL UNIQUE,
        pending_player_uuid TEXT,
        name TEXT NOT NULL COLLATE NOCASE UNIQUE,
        rp_name TEXT,
        scope TEXT NOT NULL CHECK (scope IN ('main','staff')),
        state TEXT NOT NULL CHECK (state IN ('provisioning','active','revoked','suspended')),
        thread_id TEXT UNIQUE,
        until_ms INTEGER,
        role_granted INTEGER NOT NULL DEFAULT 0,
        synced INTEGER NOT NULL DEFAULT 0,
        approval_notice_pending INTEGER NOT NULL DEFAULT 0,
        dm_pending INTEGER NOT NULL DEFAULT 0,
        read_only_account INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE TABLE IF NOT EXISTS reservations (
        player_uuid TEXT PRIMARY KEY,
        discord_id TEXT NOT NULL UNIQUE
      ) STRICT;
      CREATE TABLE IF NOT EXISTS managed_operators (
        server TEXT NOT NULL,
        player_uuid TEXT NOT NULL,
        applied_level INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (server, player_uuid)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS bans (
        discord_id TEXT PRIMARY KEY,
        player_uuid TEXT,
        delete_at INTEGER NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('banned','lifting','purged')),
        bot_block INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE TABLE IF NOT EXISTS audit (
        id INTEGER PRIMARY KEY,
        time_ms INTEGER NOT NULL,
        action TEXT NOT NULL,
        actor_id TEXT,
        target_id TEXT NOT NULL,
        reason TEXT,
        delivered INTEGER NOT NULL DEFAULT 0,
        publish_to_discord INTEGER NOT NULL DEFAULT 0
      ) STRICT;
    `);
    const linkColumns = new Set(this.all('PRAGMA table_info(links)').map(column => column.name));
    if (!linkColumns.has('read_only_account')) {
      this.db.exec('ALTER TABLE links ADD COLUMN read_only_account INTEGER NOT NULL DEFAULT 0');
    }
    if (!linkColumns.has('setup_account_updated_at')) {
      this.db.exec('ALTER TABLE links ADD COLUMN setup_account_updated_at TEXT');
    }
    if (!linkColumns.has('approval_notice_pending')) {
      this.db.exec('ALTER TABLE links ADD COLUMN approval_notice_pending INTEGER NOT NULL DEFAULT 0');
    }
    if (!linkColumns.has('pending_player_uuid')) {
      this.db.exec('ALTER TABLE links ADD COLUMN pending_player_uuid TEXT');
    }
    if (!this.all('PRAGMA table_info(audit)').some(column => column.name === 'publish_to_discord')) {
      // Keep old audit records in SQLite without replaying them into the Discord channel.
      this.db.exec('ALTER TABLE audit ADD COLUMN publish_to_discord INTEGER NOT NULL DEFAULT 0');
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS audit_pending_discord ON audit (id) WHERE publish_to_discord = 1 AND delivered = 0');
  }

  get(sql, ...params) { return this.db.prepare(sql).get(...params); }
  all(sql, ...params) { return this.db.prepare(sql).all(...params); }
  run(sql, ...params) { return this.db.prepare(sql).run(...params); }

  transaction(callback) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = callback();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  link(id) { return this.get('SELECT * FROM links WHERE discord_id = ?', id); }
  ban(id) { return this.get('SELECT * FROM bans WHERE discord_id = ?', id); }
  pendingDiscordAudit() {
    return this.all(`SELECT audit.*, links.name FROM audit
      LEFT JOIN links ON links.discord_id = audit.target_id
      WHERE audit.publish_to_discord = 1 AND audit.delivered = 0 ORDER BY audit.id LIMIT 25`);
  }
  audit(action, actor, target, reason = null) {
    this.run('INSERT INTO audit (time_ms, action, actor_id, target_id, reason, publish_to_discord) VALUES (?,?,?,?,?,?)',
      Date.now(), action, actor, target, reason, Number(Object.hasOwn(DISCORD_AUDIT_TITLES, action)));
  }
}
