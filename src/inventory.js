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
    (user_id, type, article_id, serial_item_id, from_location_id, to_location_id, quantity, fe_id, to_fe_id, issued_to, note)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    m.userId ?? null, m.type, m.articleId ?? null, m.serialItemId ?? null,
    m.fromLocationId ?? null, m.toLocationId ?? null, m.quantity ?? 0, m.feId ?? 0,
    m.toFeId != null && m.toFeId !== (m.feId ?? 0) ? m.toFeId : null, m.issuedTo ?? '', m.note ?? '');
}

// ---------------------------------------------------------------- force elements

function feName(db, feId) {
  if (!feId) return 'geen force element';
  return db.prepare('SELECT name FROM force_elements WHERE id = ?').get(feId)?.name || `#${feId}`;
}

/** Controleer een force element-id (0 = geen) en geef het als getal terug. */
function feIdOf(db, v) {
  if (v === null || v === undefined || v === '' || Number(v) === 0) return 0;
  const id = Number(v);
  if (!Number.isInteger(id) || !db.prepare('SELECT 1 FROM force_elements WHERE id = ?').get(id)) throw bad('Force element niet gevonden');
  return id;
}

/** Zoek een force element op naam; maak het aan als het nog niet bestaat. Leeg = 0. */
function feByName(db, name, { create = true } = {}) {
  const n = String(name || '').trim();
  if (!n) return 0;
  const r = db.prepare('SELECT id FROM force_elements WHERE name = ?').get(n);
  if (r) return r.id;
  if (!create) return null;
  return Number(db.prepare('INSERT INTO force_elements (name) VALUES (?)').run(n).lastInsertRowid);
}

/** allowed = null (alles) of een Set met force element-id's waarin de gebruiker mag werken. */
function checkFe(db, allowed, feId) {
  if (!allowed || allowed.has(Number(feId))) return;
  throw new HttpError(403, `Je mag niet werken in ${feId ? 'force element ' + feName(db, feId) : 'voorraad zonder force element'}`);
}

function stockQty(db, articleId, locationId, feId = 0) {
  const r = db.prepare('SELECT quantity FROM stock WHERE article_id = ? AND location_id = ? AND fe_id = ?').get(articleId, locationId, feId);
  return r ? r.quantity : 0;
}

function setStock(db, articleId, locationId, feId, qty) {
  if (qty <= 0) {
    db.prepare('DELETE FROM stock WHERE article_id = ? AND location_id = ? AND fe_id = ?').run(articleId, locationId, feId);
  } else {
    db.prepare(`INSERT INTO stock (article_id, location_id, fe_id, quantity) VALUES (?, ?, ?, ?)
      ON CONFLICT (article_id, location_id, fe_id) DO UPDATE SET quantity = excluded.quantity`).run(articleId, locationId, feId, qty);
  }
}

/** Maak een stuk met serienummer aan. */
function createSerial(db, articleId, serialNumber, locationId, feId = 0, status = 'op_voorraad') {
  const sn = String(serialNumber).trim();
  if (!sn) throw bad('Serienummer is leeg');
  const r = db.prepare(`INSERT INTO serial_items (article_id, serial_number, location_id, fe_id, status)
    VALUES (?, ?, ?, ?, ?)`).run(articleId, sn, locationId, feId, status);
  const id = Number(r.lastInsertRowid);
  db.assignCode('serial_items', id);
  return id;
}

// ---------------------------------------------------------------- mutaties
// Elke mutatie werkt binnen één force element (feId, 0 = geen). allowed beperkt de gebruiker.

/**
 * Ontvangst. Bulk: { articleId, locationId, feId, quantity }.
 * Serie: { articleId, locationId, feId, serials: ['SN1', ...] } — bestaande uitgegeven stuks komen retour.
 */
function receive(db, { articleId, locationId, feId, quantity, serials, note, userId, allowed }) {
  return db.tx(() => {
    const a = getArticle(db, articleId);
    getLocation(db, locationId);
    notOnderweg(db, locationId);
    const fe = feIdOf(db, feId);
    checkFe(db, allowed, fe);
    if (a.serial_tracked) {
      const list = (serials || []).map((s) => String(s).trim()).filter(Boolean);
      if (!list.length) throw bad('Geef minstens één serienummer op');
      const ids = [];
      for (const sn of list) {
        const existing = db.prepare('SELECT * FROM serial_items WHERE article_id = ? AND serial_number = ?').get(a.id, sn);
        if (existing) {
          if (existing.status === 'op_voorraad') throw bad(`Serienummer ${sn} is al op voorraad`);
          db.prepare("UPDATE serial_items SET status = 'op_voorraad', location_id = ?, fe_id = ?, issued_to = '' WHERE id = ?").run(locationId, fe, existing.id);
          logMovement(db, { userId, type: 'retour', articleId: a.id, serialItemId: existing.id, toLocationId: locationId, quantity: 1, feId: fe, issuedTo: existing.issued_to,
            note: [existing.issued_to && `Retour van ${existing.issued_to}`, note].filter(Boolean).join(' — ') });
          ids.push(existing.id);
        } else {
          const id = createSerial(db, a.id, sn, locationId, fe);
          logMovement(db, { userId, type: 'ontvangst', articleId: a.id, serialItemId: id, toLocationId: locationId, quantity: 1, feId: fe, note });
          ids.push(id);
        }
      }
      return { serialItemIds: ids };
    }
    const qty = int(quantity, 'Aantal', { min: 1 });
    setStock(db, a.id, locationId, fe, stockQty(db, a.id, locationId, fe) + qty);
    logMovement(db, { userId, type: 'ontvangst', articleId: a.id, toLocationId: locationId, quantity: qty, feId: fe, note });
    return { quantity: stockQty(db, a.id, locationId, fe) };
  });
}

/**
 * Verplaatsen. Bulk: { articleId, fromLocationId, feId, toLocationId, toFeId?, quantity }.
 * Serie: { serialItemId, toLocationId, toFeId? }.
 * Met toFeId gaat het naar een ander force element (overdracht); de locatie mag dan gelijk blijven.
 */
function move(db, { articleId, serialItemId, fromLocationId, toLocationId, feId, toFeId, quantity, note, userId, allowed, mayReceive }) {
  return db.tx(() => {
    getLocation(db, toLocationId);
    const out = db.prepare('SELECT id FROM locations WHERE parent_id IS NULL AND name = ? COLLATE NOCASE').get(ISSUED_LOCATION);
    if (out && Number(toLocationId) === out.id) throw bad('Naar "Onderweg" gaat het alleen via Uitgeven aan een force element');
    if (serialItemId) {
      const s = getSerial(db, serialItemId);
      if (s.status !== 'op_voorraad') throw bad(`Serienummer ${s.serial_number} is niet op voorraad`);
      const tfe = toFeId === undefined || toFeId === null || toFeId === '' ? s.fe_id : feIdOf(db, toFeId);
      const recv = checkOnderweg(db, s.location_id, s.fe_id, mayReceive);
      if (!recv) { checkFe(db, allowed, s.fe_id); checkFe(db, allowed, tfe); }
      if (s.location_id === Number(toLocationId) && tfe === s.fe_id) throw bad('Dit stuk ligt al op deze locatie');
      db.prepare('UPDATE serial_items SET location_id = ?, fe_id = ? WHERE id = ?').run(toLocationId, tfe, s.id);
      logMovement(db, { userId, type: 'verplaatsing', articleId: s.article_id, serialItemId: s.id, fromLocationId: s.location_id, toLocationId, quantity: 1, feId: s.fe_id, toFeId: tfe, note: recv ? ['Ontvangen', note].filter(Boolean).join(' — ') : note });
      return {};
    }
    const a = getArticle(db, articleId);
    if (a.serial_tracked) throw bad('Dit artikel heeft serienummers: scan of kies het serienummer');
    getLocation(db, fromLocationId);
    const fe = feIdOf(db, feId);
    const tfe = toFeId === undefined || toFeId === null || toFeId === '' ? fe : feIdOf(db, toFeId);
    const recv = checkOnderweg(db, fromLocationId, fe, mayReceive);
    if (!recv) { checkFe(db, allowed, fe); checkFe(db, allowed, tfe); }
    if (Number(fromLocationId) === Number(toLocationId) && fe === tfe) throw bad('Van- en naar-locatie zijn gelijk');
    const qty = int(quantity, 'Aantal', { min: 1 });
    const have = stockQty(db, a.id, fromLocationId, fe);
    if (have < qty) throw bad(`Op de bronlocatie liggen er maar ${have}`);
    setStock(db, a.id, fromLocationId, fe, have - qty);
    setStock(db, a.id, toLocationId, tfe, stockQty(db, a.id, toLocationId, tfe) + qty);
    logMovement(db, { userId, type: 'verplaatsing', articleId: a.id, fromLocationId, toLocationId, quantity: qty, feId: fe, toFeId: tfe, note: recv ? ['Ontvangen', note].filter(Boolean).join(' — ') : note });
    return {};
  });
}

/**
 * Uitgifte. Bulk: { articleId, fromLocationId, feId, quantity }.
 * Serie: { serialItemId, issuedTo }.
 */
function issue(db, { articleId, serialItemId, fromLocationId, feId, toFeId, quantity, issuedTo, note, userId, allowed, mayReceive }) {
  return db.tx(() => {
    // Uitgeven aan een ander force element: het wordt voorraad van dat force element, eerst op de plek "Onderweg".
    const tfe = toFeId === undefined || toFeId === null || toFeId === '' ? 0 : feIdOf(db, toFeId);
    const to = tfe ? feName(db, tfe) : String(issuedTo || '').trim();
    const fullNote = [to && `Aan: ${to}`, note].filter(Boolean).join(' — ');
    const out = tfe ? issuedLocation(db) : null;
    if (serialItemId) {
      const s = getSerial(db, serialItemId);
      if (s.status !== 'op_voorraad') throw bad(`Serienummer ${s.serial_number} is niet op voorraad`);
      if (!checkOnderweg(db, s.location_id, s.fe_id, mayReceive)) checkFe(db, allowed, s.fe_id);
      if (tfe) {
        if (tfe === s.fe_id) throw bad(`Serienummer ${s.serial_number} hoort al bij ${to}`);
        db.prepare('UPDATE serial_items SET location_id = ?, fe_id = ? WHERE id = ?').run(out, tfe, s.id);
        logMovement(db, { userId, type: 'uitgifte', articleId: s.article_id, serialItemId: s.id, fromLocationId: s.location_id, toLocationId: out, quantity: 1, feId: s.fe_id, toFeId: tfe, issuedTo: to, note: fullNote });
        return {};
      }
      db.prepare("UPDATE serial_items SET status = 'uitgegeven', location_id = NULL, issued_to = ? WHERE id = ?").run(to, s.id);
      logMovement(db, { userId, type: 'uitgifte', articleId: s.article_id, serialItemId: s.id, fromLocationId: s.location_id, quantity: 1, feId: s.fe_id, issuedTo: to, note: fullNote });
      return {};
    }
    const a = getArticle(db, articleId);
    if (a.serial_tracked) throw bad('Dit artikel heeft serienummers: scan of kies het serienummer');
    getLocation(db, fromLocationId);
    const fe = feIdOf(db, feId);
    if (!checkOnderweg(db, fromLocationId, fe, mayReceive)) checkFe(db, allowed, fe);
    const qty = int(quantity, 'Aantal', { min: 1 });
    const have = stockQty(db, a.id, fromLocationId, fe);
    if (have < qty) throw bad(`Op deze locatie liggen er maar ${have}`);
    if (tfe && tfe === fe) throw bad(`Dit ligt al bij ${to}`);
    setStock(db, a.id, fromLocationId, fe, have - qty);
    if (tfe) setStock(db, a.id, out, tfe, stockQty(db, a.id, out, tfe) + qty);
    logMovement(db, { userId, type: 'uitgifte', articleId: a.id, fromLocationId, toLocationId: out, quantity: qty, feId: fe, toFeId: tfe || null, issuedTo: to, note: fullNote });
    return {};
  });
}

/** Materiaal op "Onderweg" mag alleen de ontvanger (beheerder van dat force element) weghalen. */
function checkOnderweg(db, locationId, fe, mayReceive) {
  const out = db.prepare('SELECT id FROM locations WHERE parent_id IS NULL AND name = ? COLLATE NOCASE').get(ISSUED_LOCATION);
  if (!out || Number(locationId) !== out.id) return false;
  if (mayReceive && !mayReceive(fe)) {
    const m = db.prepare('SELECT u.display_name, u.username FROM force_elements f JOIN users u ON u.id = f.manager_id WHERE f.id = ?').get(fe);
    throw new HttpError(403, `Alleen de beheerder van ${feName(db, fe)}${m ? ` (${m.display_name || m.username})` : ''} mag dit ontvangen`);
  }
  return true;
}

/**
 * Afwijzen van materiaal op "Onderweg": het gaat terug naar het force element dat het stuurde,
 * op de plek waar het vandaan kwam. Bestaat die plek niet meer, dan blijft het op "Onderweg" voor de afzender.
 * Bulk: { articleId, feId, quantity }. Serie: { serialItemId }.
 */
function reject(db, { articleId, serialItemId, feId, quantity, note, userId, mayReceive }) {
  return db.tx(() => {
    const out = db.prepare('SELECT id FROM locations WHERE parent_id IS NULL AND name = ? COLLATE NOCASE').get(ISSUED_LOCATION)?.id;
    if (!out) throw bad('Er staat niets onderweg');
    const back = (m) => {
      if (!m) throw bad('Niet gevonden wie dit gestuurd heeft');
      const loc = m.from_location_id && db.prepare('SELECT id FROM locations WHERE id = ?').get(m.from_location_id) ? m.from_location_id : out;
      return { sender: m.fe_id, loc };
    };
    const fullNote = ['Afgewezen', note && String(note).trim()].filter(Boolean).join(' — ');
    if (serialItemId) {
      const s = getSerial(db, serialItemId);
      if (s.status !== 'op_voorraad' || s.location_id !== out) throw bad(`Serienummer ${s.serial_number} staat niet onderweg`);
      checkOnderweg(db, out, s.fe_id, mayReceive);
      const { sender, loc } = back(db.prepare("SELECT * FROM movements WHERE type = 'uitgifte' AND serial_item_id = ? AND to_location_id = ? ORDER BY id DESC LIMIT 1").get(s.id, out));
      db.prepare('UPDATE serial_items SET location_id = ?, fe_id = ? WHERE id = ?').run(loc, sender, s.id);
      logMovement(db, { userId, type: 'verplaatsing', articleId: s.article_id, serialItemId: s.id, fromLocationId: out, toLocationId: loc, quantity: 1, feId: s.fe_id, toFeId: sender, note: fullNote });
      return { toLocationId: loc, toFeId: sender };
    }
    const a = getArticle(db, articleId);
    const fe = feIdOf(db, feId);
    checkOnderweg(db, out, fe, mayReceive);
    const qty = int(quantity, 'Aantal', { min: 1 });
    const have = stockQty(db, a.id, out, fe);
    if (have < qty) throw bad(`Er staan er maar ${have} onderweg`);
    const { sender, loc } = back(db.prepare("SELECT * FROM movements WHERE type = 'uitgifte' AND article_id = ? AND to_location_id = ? AND to_fe_id = ? ORDER BY id DESC LIMIT 1").get(a.id, out, fe));
    setStock(db, a.id, out, fe, have - qty);
    setStock(db, a.id, loc, sender, stockQty(db, a.id, loc, sender) + qty);
    logMovement(db, { userId, type: 'verplaatsing', articleId: a.id, fromLocationId: out, toLocationId: loc, quantity: qty, feId: fe, toFeId: sender, note: fullNote });
    return { toLocationId: loc, toFeId: sender };
  });
}

/** Ligt deze plek op (of onder) "Onderweg"? Daar komt alleen iets via Uitgeven aan een force element. */
function isOnderweg(db, locationId) {
  const out = db.prepare('SELECT id FROM locations WHERE parent_id IS NULL AND name = ? COLLATE NOCASE').get(ISSUED_LOCATION);
  return !!out && descendantIds(db, out.id).includes(Number(locationId));
}
function notOnderweg(db, locationId) {
  if (isOnderweg(db, locationId)) throw bad('Op "Onderweg" kun je niets ontvangen of tellen: daar komt het alleen via Uitgeven aan een force element');
}

/**
 * Retour van een ontvanger (zonder serienummer): het gaat terug op voorraad en van de lijst "in bezit" van die ontvanger af.
 * { articleId, issuedTo, locationId, feId, quantity }
 */
function giveBack(db, { articleId, issuedTo, locationId, feId, quantity, note, userId, allowed }) {
  return db.tx(() => {
    const a = getArticle(db, articleId);
    if (a.serial_tracked) throw bad('Bij serienummers: ontvang het serienummer, dan komt het vanzelf retour');
    const who = String(issuedTo || '').trim();
    if (!who) throw bad('Van wie komt het terug?');
    getLocation(db, locationId);
    notOnderweg(db, locationId);
    const fe = feIdOf(db, feId);
    checkFe(db, allowed, fe);
    const qty = int(quantity, 'Aantal', { min: 1 });
    const open = outstanding(db, a.id).find((o) => o.name.toLowerCase() === who.toLowerCase());
    const have = open ? open.quantity : 0;
    if (qty > have) throw bad(have ? `${who} heeft er maar ${have} in bezit` : `${who} heeft niets van dit artikel in bezit`);
    setStock(db, a.id, locationId, fe, stockQty(db, a.id, locationId, fe) + qty);
    logMovement(db, { userId, type: 'retour', articleId: a.id, toLocationId: locationId, quantity: qty, feId: fe, issuedTo: open.name, note: [`Retour van ${open.name}`, note].filter(Boolean).join(' — ') });
    return { quantity: have - qty };
  });
}

/** Wie heeft nog iets van dit artikel in bezit (uitgegeven zonder serienummer, min retour)? Met het force element van de laatste uitgifte. */
function outstanding(db, articleId) {
  return db.prepare(`SELECT issued_to AS name,
      SUM(CASE WHEN type = 'uitgifte' THEN quantity ELSE -quantity END) AS quantity,
      (SELECT m2.fe_id FROM movements m2 WHERE m2.article_id = m.article_id AND m2.type = 'uitgifte' AND m2.issued_to = m.issued_to COLLATE NOCASE ORDER BY m2.id DESC LIMIT 1) AS fe_id
    FROM movements m WHERE article_id = ? AND serial_item_id IS NULL AND to_fe_id IS NULL AND issued_to != '' AND type IN ('uitgifte','retour')
    GROUP BY issued_to COLLATE NOCASE HAVING SUM(CASE WHEN type = 'uitgifte' THEN quantity ELSE -quantity END) > 0
    ORDER BY name`).all(articleId);
}

/** De plek "Onderweg" (bovenste niveau): uitgegeven aan een ander force element, nog niet ontvangen door de beheerder daarvan. */
const ISSUED_LOCATION = 'Onderweg';
function issuedLocation(db) {
  const r = db.prepare('SELECT id FROM locations WHERE parent_id IS NULL AND name = ? COLLATE NOCASE').get(ISSUED_LOCATION);
  if (r) return r.id;
  const id = Number(db.prepare("INSERT INTO locations (name, type, notes) VALUES (?, 'overig', ?)").run(ISSUED_LOCATION, 'Uitgegeven aan een ander force element; de beheerder daarvan ontvangt het en legt het op een plek').lastInsertRowid);
  db.assignCode('locations', id);
  return id;
}

/** Telling: zet het aantal op een locatie (binnen een force element) op de getelde waarde. */
function count(db, { articleId, locationId, feId, countedQuantity, note, userId, allowed }) {
  return db.tx(() => {
    const a = getArticle(db, articleId);
    if (a.serial_tracked) throw bad('Tellen werkt per aantal; artikelen met serienummer controleer je per stuk');
    getLocation(db, locationId);
    notOnderweg(db, locationId);
    const fe = feIdOf(db, feId);
    checkFe(db, allowed, fe);
    const counted = int(countedQuantity, 'Getelde aantal', { min: 0 });
    const have = stockQty(db, a.id, locationId, fe);
    setStock(db, a.id, locationId, fe, counted);
    const diff = counted - have;
    logMovement(db, {
      userId, type: 'telling', articleId: a.id, toLocationId: locationId, quantity: diff, feId: fe,
      note: [`Geteld: ${counted} (was ${have})`, note].filter(Boolean).join(' — '),
    });
    return { previous: have, counted, difference: diff };
  });
}

/** Afschrijven van een serie-stuk (kapot/verloren). */
function writeOffSerial(db, { serialItemId, note, userId, allowed }) {
  return db.tx(() => {
    const s = getSerial(db, serialItemId);
    checkFe(db, allowed, s.fe_id);
    db.prepare("UPDATE serial_items SET status = 'afgeschreven', location_id = NULL WHERE id = ?").run(s.id);
    logMovement(db, { userId, type: 'correctie', articleId: s.article_id, serialItemId: s.id, fromLocationId: s.location_id, quantity: -1, feId: s.fe_id, note: note || 'Afgeschreven' });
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
  if (/^P\d{5,}$/.test(upper) && (r = tryCode('recipients'))) return { type: 'recipient', id: r.id };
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
  reject, giveBack, outstanding, isOnderweg,
  HttpError, bad, notFound, int,
  getArticle, getLocation, getSerial, createSerial, logMovement, stockQty, setStock,
  feName, feIdOf, feByName, checkFe,
  receive, move, issue, count, writeOffSerial, issuedLocation, ISSUED_LOCATION,
  locationPaths, descendantIds, resolveCode, TOTAL_SQL,
  articleNumberOk, ARTICLE_NUMBER_PATTERN, ARTICLE_NUMBER_HINT,
};
