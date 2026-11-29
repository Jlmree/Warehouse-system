'use strict';
// Tellingen (telrondes): per plek producten scannen, verschillen met de voorraad zien,
// als Excel downloaden en eventueel verwerken in de voorraad.
const ExcelJS = require('exceljs');
const inv = require('./inventory');

const { bad, notFound, HttpError } = inv;

function get(db, id) {
  const st = db.prepare('SELECT * FROM stocktakes WHERE id = ?').get(Number(id));
  if (!st) throw notFound('Telling niet gevonden');
  return st;
}

/** Plekken die bij deze telling horen: de gekozen plek met alles eronder, of het hele magazijn (zonder "Onderweg"). */
function scopeIds(db, st) {
  if (st.location_id) return inv.descendantIds(db, st.location_id);
  const out = db.prepare('SELECT id FROM locations WHERE parent_id IS NULL AND name = ? COLLATE NOCASE').get(inv.ISSUED_LOCATION)?.id;
  const skip = out ? new Set(inv.descendantIds(db, out)) : new Set();
  return db.prepare('SELECT id FROM locations').all().map((r) => r.id).filter((id) => !skip.has(id));
}

function scopeText(db, st, paths = inv.locationPaths(db)) {
  return [st.location_id ? paths.get(st.location_id) || '?' : 'Hele magazijn', st.fe_id != null ? inv.feName(db, st.fe_id) : null].filter(Boolean).join(' · ');
}

function list(db) {
  const paths = inv.locationPaths(db);
  return db.prepare(`SELECT st.*, u.display_name AS created_by_name,
      (SELECT COUNT(*) FROM stocktake_locations x WHERE x.stocktake_id = st.id) AS visited,
      (SELECT COALESCE(SUM(quantity), 0) FROM stocktake_lines l WHERE l.stocktake_id = st.id) AS counted
    FROM stocktakes st LEFT JOIN users u ON u.id = st.created_by ORDER BY st.id DESC`).all()
    .map((st) => ({ ...st, scope: scopeText(db, st, paths) }));
}

function create(db, { name, locationId, feId, userId, allowed }) {
  return db.tx(() => {
    if (locationId != null) inv.getLocation(db, locationId);
    if (locationId != null && inv.isOnderweg(db, locationId)) throw bad('"Onderweg" tel je niet: dat ontvangt de beheerder van het force element');
    const fe = feId === undefined || feId === null || feId === '' ? null : inv.feIdOf(db, feId);
    if (fe != null) inv.checkFe(db, allowed, fe);
    const n = String(name || '').trim().slice(0, 100) || `Telling ${new Date().toLocaleDateString('nl-NL')}`;
    const id = Number(db.prepare('INSERT INTO stocktakes (name, location_id, fe_id, created_by) VALUES (?, ?, ?, ?)')
      .run(n, locationId ?? null, fe, userId ?? null).lastInsertRowid);
    return { id };
  });
}

function checkOpen(st) {
  if (st.status !== 'open') throw bad(st.status === 'verwerkt' ? 'Deze telling is al verwerkt' : 'Deze telling is afgesloten. Open hem weer om verder te tellen.');
}

/**
 * Eén scan of correctie verwerken.
 * - alleen locationId: plek als bekeken markeren (ook "plek is leeg")
 * - serialItemId: serienummer gevonden op deze plek (remove: true = ongedaan maken)
 * - articleId: aantal +add (standaard 1) of precies set
 * Bij een artikel dat op deze plek in meerdere force elements ligt, zonder feId: { needFe: [...] }.
 */
function count(db, { id, locationId, articleId, serialItemId, feId, add, set, remove, done, userId, allowed }) {
  return db.tx(() => {
    const st = get(db, id);
    checkOpen(st);
    if (locationId == null) throw bad('Scan of kies eerst de plek die je telt');
    const loc = inv.getLocation(db, locationId);
    if (!scopeIds(db, st).includes(loc.id)) throw bad(`${loc.name} hoort niet bij deze telling`);
    db.prepare('INSERT OR IGNORE INTO stocktake_locations (stocktake_id, location_id, user_id) VALUES (?, ?, ?)').run(st.id, loc.id, userId ?? null);
    // "Plek klaar": pas dan telt wat niet gescand is als 0
    if (done !== undefined && done !== null) {
      db.prepare("UPDATE stocktake_locations SET done = ?, user_id = ?, at = datetime('now') WHERE stocktake_id = ? AND location_id = ?").run(done ? 1 : 0, userId ?? null, st.id, loc.id);
      return { done: !!done };
    }

    if (serialItemId) {
      const s = inv.getSerial(db, serialItemId);
      if (st.fe_id != null && s.fe_id !== st.fe_id) throw bad(`Serienummer ${s.serial_number} hoort bij ${inv.feName(db, s.fe_id)}, niet bij deze telling`);
      inv.checkFe(db, allowed, s.fe_id);
      const line = db.prepare('SELECT * FROM stocktake_lines WHERE stocktake_id = ? AND serial_item_id = ?').get(st.id, s.id);
      if (remove) {
        if (line) db.prepare('DELETE FROM stocktake_lines WHERE id = ?').run(line.id);
        return { serial: s.serial_number, removed: true };
      }
      if (line && line.location_id === loc.id) return { serial: s.serial_number, already: true };
      if (line) db.prepare("UPDATE stocktake_lines SET location_id = ?, user_id = ?, updated_at = datetime('now') WHERE id = ?").run(loc.id, userId ?? null, line.id);
      else db.prepare('INSERT INTO stocktake_lines (stocktake_id, location_id, article_id, fe_id, serial_item_id, quantity, user_id) VALUES (?, ?, ?, ?, ?, 1, ?)')
        .run(st.id, loc.id, s.article_id, s.fe_id, s.id, userId ?? null);
      return { serial: s.serial_number, expectedHere: s.status === 'op_voorraad' && s.location_id === loc.id, fe: s.fe_id };
    }

    if (!articleId) return { visited: true };
    const a = inv.getArticle(db, articleId);
    if (a.serial_tracked) throw bad(`${a.name} heeft serienummers: scan het serienummer-label van elk stuk`);
    let fe;
    if (feId !== undefined && feId !== null && feId !== '') fe = inv.feIdOf(db, feId);
    else if (st.fe_id != null) fe = st.fe_id;
    else {
      const cands = [...new Set([
        ...db.prepare('SELECT fe_id FROM stock WHERE article_id = ? AND location_id = ? AND quantity > 0').all(a.id, loc.id).map((r) => r.fe_id),
        ...db.prepare('SELECT fe_id FROM stocktake_lines WHERE stocktake_id = ? AND article_id = ? AND location_id = ? AND serial_item_id IS NULL').all(st.id, a.id, loc.id).map((r) => r.fe_id),
      ])];
      if (cands.length === 1) fe = cands[0];
      else if (cands.length > 1) return { needFe: cands.map((f) => ({ id: f, name: f ? inv.feName(db, f) : 'geen force element' })) };
      else {
        // Niet verwacht op deze plek: het force element dat hier het meeste ligt
        const dom = db.prepare(`SELECT fe_id, SUM(n) n FROM (SELECT fe_id, quantity n FROM stock WHERE location_id = ? AND quantity > 0
            UNION ALL SELECT fe_id, 1 n FROM serial_items WHERE location_id = ? AND status = 'op_voorraad') GROUP BY fe_id ORDER BY n DESC LIMIT 1`).get(loc.id, loc.id);
        fe = dom ? dom.fe_id : 0;
      }
    }
    inv.checkFe(db, allowed, fe);
    const line = db.prepare('SELECT * FROM stocktake_lines WHERE stocktake_id = ? AND article_id = ? AND location_id = ? AND fe_id = ? AND serial_item_id IS NULL').get(st.id, a.id, loc.id, fe);
    const qty = set !== undefined && set !== null && set !== '' ? inv.int(set, 'Aantal', { min: 0 }) : (line ? line.quantity : 0) + inv.int(add ?? 1, 'Aantal', { min: -100000 });
    if (qty < 0) throw bad('Aantal kan niet onder 0');
    if (line) db.prepare("UPDATE stocktake_lines SET quantity = ?, user_id = ?, updated_at = datetime('now') WHERE id = ?").run(qty, userId ?? null, line.id);
    else db.prepare('INSERT INTO stocktake_lines (stocktake_id, location_id, article_id, fe_id, quantity, user_id) VALUES (?, ?, ?, ?, ?, ?)')
      .run(st.id, loc.id, a.id, fe, qty, userId ?? null);
    return { article: a.name, quantity: qty, fe, feName: fe ? inv.feName(db, fe) : '', expected: inv.stockQty(db, a.id, loc.id, fe) };
  });
}

/** Vergelijking verwacht ↔ geteld. */
function report(db, id) {
  const st = get(db, id);
  const paths = inv.locationPaths(db);
  const ids = scopeIds(db, st);
  const idSet = new Set(ids);
  const ph = ids.map(() => '?').join(',') || 'NULL';
  const feOk = (f) => st.fe_id == null || f === st.fe_id;
  const feN = (f) => (f ? inv.feName(db, f) : '');
  const visited = new Map(db.prepare(`SELECT x.location_id, x.at, x.done, u.display_name AS by FROM stocktake_locations x LEFT JOIN users u ON u.id = x.user_id WHERE x.stocktake_id = ?`)
    .all(st.id).map((r) => [r.location_id, r]));

  const rows = new Map();
  const key = (l, a, f) => `${l}|${a}|${f}`;
  const art = new Map(db.prepare('SELECT id, article_number, name, unit FROM articles').all().map((a) => [a.id, a]));
  const row = (l, a, f) => {
    const k = key(l, a, f);
    if (!rows.has(k)) {
      const ar = art.get(a) || {};
      rows.set(k, { location_id: l, location: paths.get(l) || '?', article_id: a, article_number: ar.article_number, name: ar.name, unit: ar.unit, fe_id: f, fe: feN(f), expected: 0, counted: 0 });
    }
    return rows.get(k);
  };
  for (const s of db.prepare(`SELECT article_id, location_id, fe_id, quantity FROM stock WHERE quantity > 0 AND location_id IN (${ph})`).all(...ids)) {
    if (feOk(s.fe_id)) row(s.location_id, s.article_id, s.fe_id).expected += s.quantity;
  }
  for (const l of db.prepare('SELECT * FROM stocktake_lines WHERE stocktake_id = ? AND serial_item_id IS NULL').all(st.id)) {
    row(l.location_id, l.article_id, l.fe_id).counted += l.quantity;
  }
  const isDone = (l) => !!visited.get(l)?.done;
  const out = [...rows.values()].map((r) => {
    const seen = visited.has(r.location_id);
    if (!seen) return { ...r, counted: null, diff: null, status: 'niet geteld' };
    if (!isDone(r.location_id)) return { ...r, diff: null, status: 'bezig' };
    const diff = r.counted - r.expected;
    return { ...r, diff, status: diff === 0 ? 'klopt' : diff > 0 ? 'meer' : 'minder' };
  }).filter((r) => !(r.expected === 0 && r.counted === 0))
    .sort((x, y) => x.location.localeCompare(y.location, 'nl', { numeric: true }) || String(x.article_number).localeCompare(String(y.article_number)) || x.fe.localeCompare(y.fe));

  // Serienummers
  const found = new Map(db.prepare('SELECT serial_item_id, location_id FROM stocktake_lines WHERE stocktake_id = ? AND serial_item_id IS NOT NULL').all(st.id).map((r) => [r.serial_item_id, r.location_id]));
  const sers = [];
  const expected = db.prepare(`SELECT s.*, a.article_number, a.name FROM serial_items s JOIN articles a ON a.id = s.article_id
    WHERE s.status = 'op_voorraad' AND s.location_id IN (${ph})`).all(...ids).filter((s) => feOk(s.fe_id));
  const seenSer = new Set();
  for (const s of expected) {
    seenSer.add(s.id);
    const f = found.get(s.id);
    const status = f === s.location_id ? 'gevonden' : f != null ? 'op andere plek' : isDone(s.location_id) ? 'niet gevonden' : visited.has(s.location_id) ? 'bezig' : 'niet geteld';
    sers.push({ serial_item_id: s.id, article_id: s.article_id, article_number: s.article_number, name: s.name, serial_number: s.serial_number, fe: feN(s.fe_id),
      expected_location: paths.get(s.location_id) || '', found_location: f != null ? paths.get(f) || '' : '', status });
  }
  for (const [sid, f] of found) {
    if (seenSer.has(sid)) continue;
    const s = db.prepare('SELECT s.*, a.article_number, a.name FROM serial_items s JOIN articles a ON a.id = s.article_id WHERE s.id = ?').get(sid);
    if (!s) continue;
    const where = s.status === 'op_voorraad' ? (idSet.has(s.location_id) ? paths.get(s.location_id) : `${paths.get(s.location_id) || '?'} (buiten deze telling)`) : s.status;
    sers.push({ serial_item_id: s.id, article_id: s.article_id, article_number: s.article_number, name: s.name, serial_number: s.serial_number, fe: feN(s.fe_id),
      expected_location: where || '', found_location: paths.get(f) || '', status: 'extra gevonden' });
  }
  sers.sort((x, y) => String(x.article_number).localeCompare(String(y.article_number)) || x.serial_number.localeCompare(y.serial_number, 'nl', { numeric: true }));

  const locs = ids.map((l) => ({ id: l, path: paths.get(l) || '?', visited: visited.has(l), done: isDone(l), at: visited.get(l)?.at || null, by: visited.get(l)?.by || null }))
    .sort((x, y) => x.path.localeCompare(y.path, 'nl', { numeric: true }));
  const by = db.prepare('SELECT display_name FROM users WHERE id = ?').get(st.created_by)?.display_name || '';
  const n = (f) => out.filter(f).length;
  return {
    stocktake: { ...st, scope: scopeText(db, st, paths), created_by_name: by },
    locations: locs,
    rows: out,
    serials: sers,
    summary: {
      locations: locs.length, visited: locs.filter((l) => l.done).length, busy: locs.filter((l) => l.visited && !l.done).length,
      ok: n((r) => r.status === 'klopt'), more: n((r) => r.status === 'meer'), less: n((r) => r.status === 'minder'), notCounted: n((r) => r.status === 'niet geteld'),
      serialsFound: sers.filter((s) => s.status === 'gevonden').length,
      serialsMissing: sers.filter((s) => s.status === 'niet gevonden').length,
      serialsOther: sers.filter((s) => s.status === 'op andere plek' || s.status === 'extra gevonden').length,
    },
  };
}

function setStatus(db, id, status) {
  const st = get(db, id);
  if (st.status === 'verwerkt') throw bad('Deze telling is al verwerkt');
  db.prepare(`UPDATE stocktakes SET status = ?, closed_at = ${status === 'open' ? 'NULL' : "datetime('now')"} WHERE id = ?`).run(status, st.id);
  return {};
}

/**
 * Verschillen verwerken: getelde aantallen worden de voorraad (alleen bekeken plekken),
 * serienummers die op een andere plek gevonden zijn worden daarheen verplaatst.
 * Niet gevonden serienummers blijven staan: die controleer je zelf (afschrijven bij het artikel).
 */
function apply(db, id, { userId }) {
  return db.tx(() => {
    const rep = report(db, id);
    const st = rep.stocktake;
    if (st.status === 'verwerkt') throw bad('Deze telling is al verwerkt');
    const note = `Telling: ${st.name}`;
    let n = 0;
    for (const r of rep.rows) {
      if (r.status !== 'meer' && r.status !== 'minder') continue;
      inv.count(db, { articleId: r.article_id, locationId: r.location_id, feId: r.fe_id, countedQuantity: r.counted, note, userId, allowed: null });
      n++;
    }
    let moved = 0;
    const paths = inv.locationPaths(db);
    const byPath = new Map([...paths].map(([lid, p]) => [p, lid]));
    for (const s of rep.serials) {
      if (s.status !== 'op andere plek' && s.status !== 'extra gevonden') continue;
      const ser = inv.getSerial(db, s.serial_item_id);
      if (ser.status !== 'op_voorraad') continue; // uitgegeven/afgeschreven: zelf beoordelen
      const to = byPath.get(s.found_location);
      if (!to || to === ser.location_id) continue;
      db.prepare('UPDATE serial_items SET location_id = ? WHERE id = ?').run(to, ser.id);
      inv.logMovement(db, { userId, type: 'telling', articleId: ser.article_id, serialItemId: ser.id, fromLocationId: ser.location_id, toLocationId: to, quantity: 0, feId: ser.fe_id, note: `${note} — gevonden op andere plek` });
      moved++;
    }
    db.prepare("UPDATE stocktakes SET status = 'verwerkt', closed_at = COALESCE(closed_at, datetime('now')) WHERE id = ?").run(st.id);
    return { corrected: n, moved, missingSerials: rep.summary.serialsMissing };
  });
}

function remove(db, id) {
  const st = get(db, id);
  if (st.status === 'verwerkt') throw new HttpError(400, 'Een verwerkte telling blijft bewaard');
  db.prepare('DELETE FROM stocktakes WHERE id = ?').run(st.id);
  return {};
}

async function workbook(db, id) {
  const rep = report(db, id);
  const st = rep.stocktake;
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Warehouse-system';
  wb.created = new Date();
  const header = (ws) => {
    ws.getRow(1).font = { bold: true };
    ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE5E7EB' } };
    ws.views = [{ state: 'frozen', ySplit: 1 }];
    ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: ws.columnCount } };
  };
  const color = { bezig: 'FFE0F2FE', klopt: 'FFDCFCE7', meer: 'FFFEF3C7', minder: 'FFFEE2E2', 'niet geteld': 'FFF3F4F6', gevonden: 'FFDCFCE7', 'niet gevonden': 'FFFEE2E2', 'op andere plek': 'FFFEF3C7', 'extra gevonden': 'FFFEF3C7' };
  const paint = (rowObj, status, col) => { if (color[status]) rowObj.getCell(col).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: color[status] } }; };

  const ws = wb.addWorksheet('Telling');
  ws.columns = [
    { header: 'Locatie', key: 'location', width: 32 },
    { header: 'Artikelnummer', key: 'article_number', width: 16 },
    { header: 'Benaming', key: 'name', width: 34 },
    { header: 'Force element', key: 'fe', width: 16 },
    { header: 'Verwacht', key: 'expected', width: 10 },
    { header: 'Geteld', key: 'counted', width: 10 },
    { header: 'Verschil', key: 'diff', width: 10 },
    { header: 'Eenheid', key: 'unit', width: 9 },
    { header: 'Status', key: 'status', width: 14 },
  ];
  for (const r of rep.rows) paint(ws.addRow(r), r.status, 'status');
  header(ws);

  const ws2 = wb.addWorksheet('Serienummers');
  ws2.columns = [
    { header: 'Artikelnummer', key: 'article_number', width: 16 },
    { header: 'Benaming', key: 'name', width: 30 },
    { header: 'Serienummer', key: 'serial_number', width: 18 },
    { header: 'Force element', key: 'fe', width: 16 },
    { header: 'Verwachte plek', key: 'expected_location', width: 32 },
    { header: 'Gevonden op', key: 'found_location', width: 32 },
    { header: 'Status', key: 'status', width: 15 },
  ];
  for (const s of rep.serials) paint(ws2.addRow(s), s.status, 'status');
  header(ws2);

  const ws3 = wb.addWorksheet('Plekken');
  ws3.columns = [
    { header: 'Locatie', key: 'path', width: 36 },
    { header: 'Geteld', key: 'v', width: 12 },
    { header: 'Door', key: 'by', width: 20 },
    { header: 'Tijd', key: 'at', width: 20 },
  ];
  for (const l of rep.locations) ws3.addRow({ ...l, v: l.done ? 'klaar' : l.visited ? 'bezig' : 'nee' });
  header(ws3);

  const ws4 = wb.addWorksheet('Info');
  ws4.columns = [{ header: 'Telling', key: 'k', width: 22 }, { header: st.name, key: 'v', width: 40 }];
  const s = rep.summary;
  for (const [k, v] of [
    ['Bereik', st.scope], ['Gestart door', st.created_by_name], ['Gestart op', st.created_at], ['Status', st.status], ['Afgesloten op', st.closed_at || ''],
    ['Plekken klaar', `${s.visited} van ${s.locations}${s.busy ? ` (${s.busy} bezig)` : ''}`], ['Regels klopt', s.ok], ['Regels meer', s.more], ['Regels minder', s.less], ['Regels niet geteld', s.notCounted],
    ['Serienummers gevonden', s.serialsFound], ['Serienummers niet gevonden', s.serialsMissing], ['Serienummers op andere plek', s.serialsOther],
  ]) ws4.addRow({ k, v });
  ws4.getRow(1).font = { bold: true };
  return wb.xlsx.writeBuffer();
}

module.exports = { list, create, count, report, setStatus, apply, remove, workbook, get };
