ALTER TABLE ssh_daemon_endpoints ADD COLUMN migration_state TEXT
  CHECK (migration_state IN ('pending', 'completed'));

CREATE TABLE ssh_detached_terminals (
  channel_id TEXT PRIMARY KEY
);
