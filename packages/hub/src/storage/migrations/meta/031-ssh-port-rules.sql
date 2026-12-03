CREATE TABLE ssh_port_authority (
  host_id TEXT PRIMARY KEY REFERENCES hosts(id) ON DELETE CASCADE,
  route TEXT NOT NULL
) STRICT;

CREATE TABLE ssh_port_rules (
  id TEXT PRIMARY KEY,
  host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  local_port INTEGER NOT NULL CHECK (local_port BETWEEN 1 AND 65535),
  remote_host TEXT NOT NULL,
  remote_port INTEGER NOT NULL CHECK (remote_port BETWEEN 1 AND 65535),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  revision INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE INDEX ssh_port_rules_by_host ON ssh_port_rules(host_id, local_port, id);
CREATE UNIQUE INDEX ssh_port_enabled_listener ON ssh_port_rules(local_port) WHERE enabled = 1;

-- A hub from before SSH ports also writes hosts.type when it edits a host.
CREATE TRIGGER ssh_port_rules_on_local_host
AFTER UPDATE OF type ON hosts
WHEN OLD.type = 'ssh' AND NEW.type = 'local'
BEGIN
  UPDATE ssh_port_rules SET enabled = 0, revision = revision + 1 WHERE host_id = NEW.id;
END;

INSERT INTO schema_version VALUES (31, datetime('now'));
