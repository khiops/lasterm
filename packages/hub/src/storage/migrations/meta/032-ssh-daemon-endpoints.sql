CREATE TABLE ssh_daemon_endpoints (
  host_id TEXT PRIMARY KEY REFERENCES hosts(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  route TEXT NOT NULL,
  username TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('release', 'dev')),
  state_dir TEXT NOT NULL,
  recovering INTEGER NOT NULL CHECK (recovering IN (0, 1, 2)),
  launch_deadline INTEGER,
  binary_sha256 TEXT
);
