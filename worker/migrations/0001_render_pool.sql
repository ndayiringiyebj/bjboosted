CREATE TABLE IF NOT EXISTS routing_services (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  base_url TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS routing_usage (
  service_id TEXT NOT NULL,
  month_key TEXT NOT NULL,
  bytes INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (service_id, month_key),
  FOREIGN KEY (service_id) REFERENCES routing_services(id) ON DELETE CASCADE
);
