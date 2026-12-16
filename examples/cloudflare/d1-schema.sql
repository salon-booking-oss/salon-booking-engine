-- D1 tables for src/store/d1.cjs (the worker also creates them on first start).
-- wrangler d1 execute <database_name> --remote --file=node_modules/salon-booking-engine/examples/cloudflare/d1-schema.sql
CREATE TABLE IF NOT EXISTS docs (path TEXT PRIMARY KEY, json TEXT, version INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS store_meta (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL);
INSERT OR IGNORE INTO store_meta (id, version) VALUES (1, 0);
CREATE TABLE IF NOT EXISTS store_guard (ok INTEGER NOT NULL);
