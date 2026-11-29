'use strict';
// Kernlogica van de voorraad: ontvangen, verplaatsen, uitgeven, tellen.
// Alle functies gooien een HttpError bij ongeldige invoer.

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const bad = (msg) => new HttpError(400, msg);
const notFound = (msg) => new HttpError(404, msg);

function int(v, name, { min = 0 } = {}) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min) throw bad(`${name} moet een geheel getal ≥ ${min} zijn`);
  return n;
}

function getArticle(db, id) {
  const a = db.prepare('SELECT * FROM articles WHERE id = ?').get(id);
  if (!a) throw notFound('Artikel niet gevonden');
  return a;
}

function getLocation(db, id) {
  const l = db.prepare('SELECT * FROM locations WHERE id = ?').get(id);
  if (!l) throw notFound('Locatie niet gevonden');
  return l;
}

function getSerial(db, id) {
  const s = db.prepare('SELECT * FROM serial_items WHERE id = ?').get(id);
  if (!s) throw notFound('Serienummer niet gevonden');
  return s;
}

function logMovement(db, m) {
  db.prepare(`INSERT INTO movements
    (user_id, type, article_id, serial_item_id, from_location_id, to_location_id, quantity, note)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
    m.userId ?? null, m.type, m.articleId ?? null, m.serialItemId ?? null,
    m.fromLocationId ?? null, m.toLocationId ?? null, m.quantity ?? 0, m.note ?? '');
}

function stockQty(db, articleId, locationId) {
  const r = db.prepare('SELECT quantity FROM stock WHERE article_id = ? AND location_id = ?').get(articleId, locationId);
  return r ? r.quantity : 0;
}

function setStock(db, articleId, locationId, qty) {
  if (qty <= 0) {
    db.prepare('DELETE FROM stock WHERE article_id = ? AND location_id = ?').run(articleId, locationId);
  } else {
    db.prepare(`INSERT INTO stock (article_id, location_id, quantity) VALUES (?, ?, ?)
      ON CONFLICT (article_id, location_id) DO UPDATE SET quantity = excluded.quantity`).run(articleId, locationId, qty);
  }
}

/** Maak een stuk met serienummer aan (of geef het bestaande terug). */
function createSerial(db, articleId, serialNumber, locationId, status = 'op_voorraad') {
  const sn = String(serialNumber).trim();
  if (!sn) throw bad('Serienummer is leeg');
  const r = db.prepare(`INSERT INTO serial_items (article_id, serial_number, location_id, status)
    VALUES (?, ?, ?, ?)`).run(articleId, sn, locationId, status);
  const id = Number(r.lastInsertRowid);
  db.assignCode('serial_items', id);
  return id;
}

// ---------------------------------------------------------------- mutaties

/**
 * Ontvangst. Bulk: { articleId, locationId, quantity }.
 * Serie: { articleId, locationId, serials: ['SN1', ...] } — bestaande uitgegeven stuks komen retour.
 */
function receive(db, { articleId, locationId, quantity, serials, note, userId }) {
  return db.tx(() => {
    const a = getArticle(db, articleId);
    getLocation(db, locationId);
    if (a.serial_tracked) {
      const list = (serials || []).map((s) => String(s).trim()).filter(Boolean);
      if (!list.length) throw bad('Geef minstens één serienummer op');
      const ids = [];
      for (const sn of list) {
        const existing = db.prepare('SELECT * FROM serial_items WHERE article_id = ? AND serial_number = ?').get(a.id, sn);
        if (existing) {
          if (existing.status === 'op_voorraad') throw bad(`Serienummer ${sn} is al op voorraad`);
          db.prepare("UPDATE serial_items SET status = 'op_voorraad', location_id = ?, issued_to = '' WHERE id = ?").run(locationId, existing.id);
          logMovement(db, { userId, type: 'retour', articleId: a.id, serialItemId: existing.id, toLocationId: locationId, quantity: 1, note });
          ids.push(existing.id);
        } else {
          const id = createSerial(db, a.id, sn, locationId);
          logMovement(db, { userId, type: 'ontvangst', articleId: a.id, serialItemId: id, toLocationId: locationId, quantity: 1, note });
          ids.push(id);
        }
      }
      return { serialItemIds: ids };
    }
    const qty = int(quantity, 'Aantal', { min: 1 });
    setStock(db, a.id, locationId, stockQty(db, a.id, locationId) + qty);
    logMovement(db, { userId, type: 'ontvangst', articleId: a.id, toLocationId: locationId, quantity: qty, note });
    return { quantity: stockQty(db, a.id, locationId) };
  });
}

/**
 * Verplaatsen. Bulk: { articleId, fromLocationId, toLocationId, quantity }.
 * Serie: { serialItemId, toLocationId }.
 */
function move(db, { articleId, serialItemId, fromLocationId, toLocationId, quantity, note, userId }) {
  return db.tx(() => {
    getLocation(db, toLocationId);
    if (serialItemId) {
      const s = getSerial(db, serialItemId);
      if (s.status !== 'op_voorraad') throw bad(`Serienummer ${s.serial_number} is niet op voorraad`);
      if (s.location_id === Number(toLocationId)) throw bad('Dit stuk ligt al op deze locatie');
      db.prepare('UPDATE serial_items SET location_id = ? WHERE id = ?').run(toLocationId, s.id);
      logMovement(db, { userId, type: 'verplaatsing', articleId: s.article_id, serialItemId: s.id, fromLocationId: s.location_id, toLocationId, quantity: 1, note });
      return {};
    }
    const a = getArticle(db, articleId);
    if (a.serial_tracked) throw bad('Dit artikel heeft serienummers: scan of kies het serienummer');
    getLocation(db, fromLocationId);
    if (Number(fromLocationId) === Number(toLocationId)) throw bad('Van- en naar-locatie zijn gelijk');
    const qty = int(quantity, 'Aantal', { min: 1 });
    const have = stockQty(db, a.id, fromLocationId);
    if (have < qty) throw bad(`Op de bronlocatie liggen er maar ${have}`);
    setStock(db, a.id, fromLocationId, have - qty);
    setStock(db, a.id, toLocationId, stockQty(db, a.id, toLocationId) + qty);
    logMovement(db, { userId, type: 'verplaatsing', articleId: a.id, fromLocationId, toLocationId, quantity: qty, note });
    return {};
  });
}

/**
 * Uitgifte. Bulk: { articleId, fromLocationId, quantity }.
 * Serie: { serialItemId, issuedTo }.
 */
function issue(db, { articleId, serialItemId, fromLocationId, quantity, issuedTo, note, userId }) {
  return db.tx(() => {
    const to = String(issuedTo || '').trim();
    const fullNote = [to && `Aan: ${to}`, note].filter(Boolean).join(' — ');
    if (serialItemId) {
      const s = getSerial(db, serialItemId);
      if (s.status !== 'op_voorraad') throw bad(`Serienummer ${s.serial_number} is niet op voorraad`);
      db.prepare("UPDATE serial_items SET status = 'uitgegeven', location_id = NULL, issued_to = ? WHERE id = ?").run(to, s.id);
      logMovement(db, { userId, type: 'uitgifte', articleId: s.article_id, serialItemId: s.id, fromLocationId: s.location_id, quantity: 1, note: fullNote });
      return {};
    }
    const a = getArticle(db, articleId);
    if (a.serial_tracked) throw bad('Dit artikel heeft serienummers: scan of kies het serienummer');
    getLocation(db, fromLocationId);
    const qty = int(quantity, 'Aantal', { min: 1 });
    const have = stockQty(db, a.id, fromLocationId);
    if (have < qty) throw bad(`Op deze locatie liggen er maar ${have}`);
    setStock(db, a.id, fromLocationId, have - qty);
    logMovement(db, { userId, type: 'uitgifte', articleId: a.id, fromLocationId, quantity: qty, note: fullNote });
    return {};
  });
}

/** Telling: zet het aantal op een locatie op de getelde waarde. */
function count(db, { articleId, locationId, countedQuantity, note, userId }) {
  return db.tx(() => {
    const a = getArticle(db, articleId);
    if (a.serial_tracked) throw bad('Tellen werkt per aantal; artikelen met serienummer controleer je per stuk');
    getLocation(db, locationId);
    const counted = int(countedQuantity, 'Getelde aantal', { min: 0 });
    const have = stockQty(db, a.id, locationId);
    setStock(db, a.id, locationId, counted);
    const diff = counted - have;
    logMovement(db, {
      userId, type: 'telling', articleId: a.id, toLocationId: locationId, quantity: diff,
      note: [`Geteld: ${counted} (was ${have})`, note].filter(Boolean).join(' — '),
    });
    return { previous: have, counted, difference: diff };
  });
}

/** Afschrijven van een serie-stuk (kapot/verloren). */
function writeOffSerial(db, { serialItemId, note, userId }) {
  return db.tx(() => {
    const s = getSerial(db, serialItemId);
    db.prepare("UPDATE serial_items SET status = 'afgeschreven', location_id = NULL WHERE id = ?").run(s.id);
    logMovement(db, { userId, type: 'correctie', articleId: s.article_id, serialItemId: s.id, fromLocationId: s.location_id, quantity: -1, note: note || 'Afgeschreven' });
    return {};
  });
}

// ---------------------------------------------------------------- opvragen

/** Kaart van alle locaties met volledig pad, bijv. "Stelling A › Plank 3". */
function locationPaths(db) {
  const rows = db.prepare('SELECT id, name, parent_id FROM locations').all();
  const byId = new Map(rows.map((r) => [r.id, r]));
  const cache = new Map();
  const pathOf = (id, seen = new Set()) => {
    if (cache.has(id)) return cache.get(id);
    const r = byId.get(id);
    if (!r) return '';
    if (seen.has(id)) return r.name; // beveiliging tegen lussen
    seen.add(id);
    const p = r.parent_id ? `${pathOf(r.parent_id, seen)} › ${r.name}` : r.name;
    cache.set(id, p);
    return p;
  };
  const out = new Map();
  for (const r of rows) out.set(r.id, pathOf(r.id));
  return out;
}

/** Alle onderliggende locatie-id's (inclusief zichzelf). */
function descendantIds(db, id) {
  return db.prepare(`
    WITH RECURSIVE t(id) AS (SELECT ? UNION ALL SELECT l.id FROM locations l JOIN t ON l.parent_id = t.id)
    SELECT id FROM t`).all(id).map((r) => r.id);
}

/** Totale voorraad per artikel (bulk + stuks op voorraad). */
const TOTAL_SQL = `
  (CASE WHEN a.serial_tracked = 1
     THEN (SELECT COUNT(*) FROM serial_items s WHERE s.article_id = a.id AND s.status = 'op_voorraad')
     ELSE (SELECT COALESCE(SUM(quantity), 0) FROM stock st WHERE st.article_id = a.id) END)`;

/** Zoek wat een gescande code is: artikel, locatie of serienummer. */
// Verwacht formaat van artikelnummers. Standaard: 11 cijfers, beginnend met 1000 of 2000
// (dus ook 10000 en 20000). Aan te passen met ARTICLE_NUMBER_PATTERN; leeg = geen controle.
const ENV = typeof process !== 'undefined' && process.env ? process.env : {};
const ARTICLE_NUMBER_PATTERN = ENV.ARTICLE_NUMBER_PATTERN ?? '^[12]000\\d{7}$';
const ARTICLE_NUMBER_HINT = ENV.ARTICLE_NUMBER_HINT
  ?? (ENV.ARTICLE_NUMBER_PATTERN == null ? '11 cijfers, begint met 1000, 10000, 2000 of 20000' : '');
let articleNumberRe = null;
try { articleNumberRe = ARTICLE_NUMBER_PATTERN ? new RegExp(ARTICLE_NUMBER_PATTERN) : null; } catch { articleNumberRe = null; }
/** true als het nummer het verwachte formaat heeft (of als er geen controle is ingesteld). */
const articleNumberOk = (nr) => !articleNumberRe || articleNumberRe.test(String(nr));

function resolveCode(db, raw) {
  const code = String(raw || '').trim();
  if (!code) throw bad('Lege code');
  const upper = code.toUpperCase();
  const tryCode = (table) => db.prepare(`SELECT id FROM ${table} WHERE code = ?`).get(upper);
  let r;
  if (/^A\d{5,}$/.test(upper) && (r = tryCode('articles'))) return { type: 'article', id: r.id };
  if (/^L\d{5,}$/.test(upper) && (r = tryCode('locations'))) return { type: 'location', id: r.id };
  if (/^S\d{5,}$/.test(upper) && (r = tryCode('serial_items'))) return { type: 'serial', id: r.id };
  r = db.prepare('SELECT id FROM articles WHERE article_number = ?').get(code);
  if (r) return { type: 'article', id: r.id };
  // Getypt met spaties, punten of streepjes (bijv. 10000 123 456): probeer alleen de cijfers.
  if (/^[\d .\-]+$/.test(code) && /[ .\-]/.test(code)) {
    r = db.prepare('SELECT id FROM articles WHERE article_number = ?').get(code.replace(/\D/g, ''));
    if (r) return { type: 'article', id: r.id };
  }
  const serials = db.prepare('SELECT id FROM serial_items WHERE serial_number = ? COLLATE NOCASE').all(code);
  if (serials.length === 1) return { type: 'serial', id: serials[0].id };
  if (serials.length > 1) return { type: 'serial_multiple', ids: serials.map((s) => s.id) };
  r = db.prepare('SELECT id FROM locations WHERE name = ? COLLATE NOCASE').all(code);
  if (r.length === 1) return { type: 'location', id: r[0].id };
  throw notFound(`Code "${code}" niet gevonden`);
}

module.exports = {
  HttpError, bad, notFound, int,
  getArticle, getLocation, getSerial, createSerial, logMovement, stockQty, setStock,
  receive, move, issue, count, writeOffSerial,
  locationPaths, descendantIds, resolveCode, TOTAL_SQL,
  articleNumberOk, ARTICLE_NUMBER_PATTERN, ARTICLE_NUMBER_HINT,
};
