-- Detailed logging, per machine (#1339): 'local' for the hub's own computer, or
-- the id of a remote host. Times are milliseconds since 1970.
CREATE TABLE log_detail_machines (
  machine_id TEXT PRIMARY KEY,
  ends_at INTEGER,
  ended_at INTEGER,
  excepted INTEGER NOT NULL DEFAULT 0 CHECK (excepted IN (0, 1))
);

-- A host that is deleted, or becomes a local one, takes its state with it, in
-- the same transaction.
CREATE TRIGGER log_detail_host_deleted AFTER DELETE ON hosts
BEGIN
  DELETE FROM log_detail_machines WHERE machine_id = OLD.id;
END;

CREATE TRIGGER log_detail_host_converted AFTER UPDATE OF type ON hosts
WHEN NEW.type <> 'ssh'
BEGIN
  DELETE FROM log_detail_machines WHERE machine_id = NEW.id;
END;
