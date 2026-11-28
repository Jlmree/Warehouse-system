'use strict';
// Database-laag op basis van de ingebouwde SQLite van Node.js (geen native modules nodig).
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const SCHEMA = `
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY,
  username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name  TEXT NOT NULL DEFAULT '',
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('admin','beheerder','gebruiker','lezer')),
  active        INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sessions (
  token      TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS locations (
  id         INTEGER PRIMARY KEY,
  code       TEXT UNIQUE,
  name       TEXT NOT NULL,
  type       TEXT NOT NULL DEFAULT 'overig',
  parent_id  INTEGER REFERENCES locations(id) ON DELETE RESTRICT,
  notes      TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_locations_parent ON locations(parent_id);

CREATE TABLE IF NOT EXISTS articles (
  id             INTEGER PRIMARY KEY,
  code           TEXT UNIQUE,
  article_number TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name           TEXT NOT NULL,
  force_element  TEXT NOT NULL DEFAULT '',
  description    TEXT NOT NULL DEFAULT '',
  unit           TEXT NOT NULL DEFAULT 'st',
  min_stock      INTEGER NOT NULL DEFAULT 0,
  serial_tracked INTEGER NOT NULL DEFAULT 0,
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_articles_fe ON articles(force_element);

-- Bulkvoorraad: aantal per artikel per locatie
CREATE TABLE IF NOT EXISTS stock (
  article_id  INTEGER NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
  location_id INTEGER NOT NULL REFERENCES locations(id) ON DELETE RESTRICT,
  quantity    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (article_id, location_id)
);
CREATE INDEX IF NOT EXISTS idx_stock_location ON stock(location_id);

-- Stuks met serienummer
CREATE TABLE IF NOT EXISTS serial_items (
  id            INTEGER PRIMARY KEY,
  code          TEXT UNIQUE,
  article_id    INTEGER NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
  serial_number TEXT NOT NULL,
  location_id   INTEGER REFERENCES locations(id) ON DELETE RESTRICT,
  status        TEXT NOT NULL DEFAULT 'op_voorraad' CHECK (status IN ('op_voorraad','uitgegeven','afgeschreven')),
  issued_to     TEXT NOT NULL DEFAULT '',
  notes         TEXT NOT NULL DEFAULT '',
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (article_id, serial_number)
);
CREATE INDEX IF NOT EXISTS idx_serial_location ON serial_items(location_id);
CREATE INDEX IF NOT EXISTS idx_serial_sn ON serial_items(serial_number);

-- Historie van alle mutaties
CREATE TABLE IF NOT EXISTS movements (
  id               INTEGER PRIMARY KEY,
  created_at       TEXT NOT NULL DEFAULT (datetime('now')),
  user_id          INTEGER REFERENCES users(id) ON DELETE SET NULL,
  type             TEXT NOT NULL CHECK (type IN ('ontvangst','verplaatsing','uitgifte','telling','correctie','import','retour')),
  article_id       INTEGER REFERENCES articles(id) ON DELETE CASCADE,
  serial_item_id   INTEGER REFERENCES serial_items(id) ON DELETE SET NULL,
  from_location_id INTEGER REFERENCES locations(id) ON DELETE SET NULL,
  to_location_id   INTEGER REFERENCES locations(id) ON DELETE SET NULL,
  quantity         INTEGER NOT NULL DEFAULT 0,
  note             TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_movements_article ON movements(article_id);
CREATE INDEX IF NOT EXISTS idx_movements_created ON movements(created_at);
`;

const PREFIX = { articles: 'A', locations: 'L', serial_items: 'S' };

function open(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA);

  /** Voer fn uit binnen een transactie. */
  db.tx = (fn) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const r = fn();
      db.exec('COMMIT');
      return r;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  };

  /** Ken een korte QR-code toe (bijv. A00042) aan een net aangemaakte rij. */
  db.assignCode = (table, id) => {
    const code = PREFIX[table] + String(id).padStart(5, '0');
    db.prepare(`UPDATE ${table} SET code = ? WHERE id = ?`).run(code, id);
    return code;
  };

  return db;
}

module.exports = { open };
