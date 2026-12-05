ALTER TABLE ssh_daemon_endpoints ADD COLUMN migration_pending INTEGER NOT NULL DEFAULT 0
  CHECK (migration_pending IN (0, 1));

CREATE TABLE ssh_detached_terminals (
  channel_id TEXT PRIMARY KEY
);
