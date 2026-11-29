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

-- Force elements: sets materiaal die bij elkaar horen. fe_id 0 = geen force element.
CREATE TABLE IF NOT EXISTS force_elements (
  id         INTEGER PRIMARY KEY,
  name       TEXT NOT NULL UNIQUE COLLATE NOCASE,
  notes      TEXT NOT NULL DEFAULT '',
  manager_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Gebruikers die alleen in bepaalde force elements mogen werken (geen regels = alle)
CREATE TABLE IF NOT EXISTS user_force_elements (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  fe_id   INTEGER NOT NULL REFERENCES force_elements(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, fe_id)
);

-- Bulkvoorraad: aantal per artikel per locatie per force element
CREATE TABLE IF NOT EXISTS stock (
  article_id  INTEGER NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
  location_id INTEGER NOT NULL REFERENCES locations(id) ON DELETE RESTRICT,
  fe_id       INTEGER NOT NULL DEFAULT 0,
  quantity    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (article_id, location_id, fe_id)
);
CREATE INDEX IF NOT EXISTS idx_stock_location ON stock(location_id);

-- Stuks met serienummer
CREATE TABLE IF NOT EXISTS serial_items (
  id            INTEGER PRIMARY KEY,
  code          TEXT UNIQUE,
  article_id    INTEGER NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
  serial_number TEXT NOT NULL,
  location_id   INTEGER REFERENCES locations(id) ON DELETE RESTRICT,
  fe_id         INTEGER NOT NULL DEFAULT 0,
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
  fe_id            INTEGER NOT NULL DEFAULT 0,
  to_fe_id         INTEGER,
  issued_to        TEXT NOT NULL DEFAULT '',
  note             TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_movements_article ON movements(article_id);
CREATE INDEX IF NOT EXISTS idx_movements_created ON movements(created_at);

-- Ontvangers: personen, ploegen of eenheden waaraan wordt uitgegeven (QR-code P00001)
-- Norm per force element: hoeveel een set van dit artikel hoort te hebben
CREATE TABLE IF NOT EXISTS fe_norms (
  article_id INTEGER NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
  fe_id      INTEGER NOT NULL REFERENCES force_elements(id) ON DELETE CASCADE,
  quantity   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (article_id, fe_id)
);

-- Tellingen (telrondes): producten scannen per plek, verschillen zien en als Excel downloaden
CREATE TABLE IF NOT EXISTS stocktakes (
  id          INTEGER PRIMARY KEY,
  name        TEXT NOT NULL,
  location_id INTEGER REFERENCES locations(id) ON DELETE SET NULL,
  fe_id       INTEGER,
  status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','afgesloten','verwerkt')),
  created_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  closed_at   TEXT,
  note        TEXT NOT NULL DEFAULT ''
);
-- Plekken die in een telling bekeken zijn (ook als ze leeg bleken)
CREATE TABLE IF NOT EXISTS stocktake_locations (
  stocktake_id INTEGER NOT NULL REFERENCES stocktakes(id) ON DELETE CASCADE,
  location_id  INTEGER NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
  user_id      INTEGER REFERENCES users(id) ON DELETE SET NULL,
  at           TEXT NOT NULL DEFAULT (datetime('now')),
  done         INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (stocktake_id, location_id)
);
-- Getelde aantallen (bulk) en gevonden serienummers (quantity 1)
CREATE TABLE IF NOT EXISTS stocktake_lines (
  id             INTEGER PRIMARY KEY,
  stocktake_id   INTEGER NOT NULL REFERENCES stocktakes(id) ON DELETE CASCADE,
  location_id    INTEGER NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
  article_id     INTEGER NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
  fe_id          INTEGER NOT NULL DEFAULT 0,
  serial_item_id INTEGER REFERENCES serial_items(id) ON DELETE CASCADE,
  quantity       INTEGER NOT NULL DEFAULT 0,
  user_id        INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_at     TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_stl_take ON stocktake_lines(stocktake_id);

CREATE TABLE IF NOT EXISTS recipients (
  id         INTEGER PRIMARY KEY,
  code       TEXT UNIQUE,
  name       TEXT NOT NULL UNIQUE COLLATE NOCASE,
  kind       TEXT NOT NULL DEFAULT 'persoon',
  notes      TEXT NOT NULL DEFAULT '',
  active     INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`;

const PREFIX = { articles: 'A', locations: 'L', serial_items: 'S', recipients: 'P' };

const columns = (db, table) => db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);

/**
 * Oudere databases: force element zat op het artikel. Zet het om naar voorraad en serienummers.
 */
function migrate(db) {
  if (!columns(db, 'stocktake_locations').includes('done')) db.exec('ALTER TABLE stocktake_locations ADD COLUMN done INTEGER NOT NULL DEFAULT 0');
  if (!columns(db, 'stock').includes('fe_id')) {
    db.exec('BEGIN');
    try {
      db.exec(`INSERT OR IGNORE INTO force_elements (name) SELECT DISTINCT force_element FROM articles WHERE force_element != ''`);
      db.exec(`CREATE TABLE stock_new (
        article_id  INTEGER NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
        location_id INTEGER NOT NULL REFERENCES locations(id) ON DELETE RESTRICT,
        fe_id       INTEGER NOT NULL DEFAULT 0,
        quantity    INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (article_id, location_id, fe_id))`);
      db.exec(`INSERT INTO stock_new (article_id, location_id, fe_id, quantity)
        SELECT st.article_id, st.location_id, COALESCE(fe.id, 0), st.quantity
        FROM stock st JOIN articles a ON a.id = st.article_id LEFT JOIN force_elements fe ON fe.name = a.force_element`);
      db.exec('DROP TABLE stock');
      db.exec('ALTER TABLE stock_new RENAME TO stock');
      db.exec('CREATE INDEX IF NOT EXISTS idx_stock_location ON stock(location_id)');
      if (!columns(db, 'serial_items').includes('fe_id')) {
        db.exec('ALTER TABLE serial_items ADD COLUMN fe_id INTEGER NOT NULL DEFAULT 0');
        db.exec(`UPDATE serial_items SET fe_id = COALESCE((SELECT fe.id FROM articles a JOIN force_elements fe ON fe.name = a.force_element
          WHERE a.id = serial_items.article_id), 0)`);
      }
      if (!columns(db, 'movements').includes('fe_id')) {
        db.exec('ALTER TABLE movements ADD COLUMN fe_id INTEGER NOT NULL DEFAULT 0');
        db.exec('ALTER TABLE movements ADD COLUMN to_fe_id INTEGER');
        db.exec(`UPDATE movements SET fe_id = COALESCE((SELECT fe.id FROM articles a JOIN force_elements fe ON fe.name = a.force_element
          WHERE a.id = movements.article_id), 0)`);
      }
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_stock_fe ON stock(fe_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_serial_fe ON serial_items(fe_id)');
  if (!columns(db, 'movements').includes('issued_to')) {
    db.exec("ALTER TABLE movements ADD COLUMN issued_to TEXT NOT NULL DEFAULT ''");
    // Oude uitgiftes: naam staat in de opmerking als "Aan: naam"
    for (const m of db.prepare("SELECT id, note FROM movements WHERE type = 'uitgifte' AND note LIKE 'Aan: %'").all()) {
      db.prepare('UPDATE movements SET issued_to = ? WHERE id = ?').run(m.note.slice(5).split(' — ')[0].trim(), m.id);
    }
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_movements_issued ON movements(issued_to)');
  if (!columns(db, 'force_elements').includes('manager_id')) {
    db.exec('ALTER TABLE force_elements ADD COLUMN manager_id INTEGER REFERENCES users(id) ON DELETE SET NULL');
  }
  // Oude naam van de plek voor materiaal dat naar een ander force element gaat
  db.exec("UPDATE locations SET name = 'Onderweg' WHERE parent_id IS NULL AND name = 'Uitgegeven' AND NOT EXISTS (SELECT 1 FROM locations WHERE parent_id IS NULL AND name = 'Onderweg')");
}

function open(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA);
  migrate(db);

  /** Voer fn uit binnen een transactie. */
  let depth = 0; // geneste aanroepen lopen mee in de buitenste transactie
  db.tx = (fn) => {
    if (depth > 0) { depth++; try { return fn(); } finally { depth--; } }
    db.exec('BEGIN IMMEDIATE');
    depth = 1;
    try {
      const r = fn();
      db.exec('COMMIT');
      return r;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    } finally {
      depth = 0;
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
