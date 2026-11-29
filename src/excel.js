'use strict';
// Excel-import en -export.
const ExcelJS = require('exceljs');
const inv = require('./inventory');

// Herkende kolomkoppen (kleine letters, zonder spaties/leestekens).
const HEADER_ALIASES = {
  article_number: ['artikelnummer', 'artikelnr', 'artnr', 'artikel', 'itemnummer', 'itemnr', 'partnummer', 'partnumber', 'nsn'],
  name: ['benaming', 'omschrijving', 'naam', 'beschrijving', 'description', 'name'],
  force_element: ['forceelement', 'fe', 'groep', 'group'],
  serial: ['serienummer', 'serienummers', 'serienr', 'serial', 'serialnumber', 'sn'],
  quantity: ['aantal', 'hoeveelheid', 'qty', 'quantity', 'stuks'],
  location: ['locatie', 'plaats', 'opslaglocatie', 'location'],
  min_stock: ['minimum', 'minimumvoorraad', 'minvoorraad', 'min'],
  unit: ['eenheid', 'unit'],
};

const DEFAULT_LOCATION = 'Nog in te delen';

const norm = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

function cellText(cell) {
  const v = cell?.value;
  if (v == null) return '';
  if (typeof v === 'object') {
    if (v.richText) return v.richText.map((t) => t.text).join('').trim();
    if (v.text != null) return String(v.text).trim();
    if (v.result != null) return String(v.result).trim();
    if (v instanceof Date) return v.toISOString().slice(0, 10);
  }
  return String(v).trim();
}

/** Lees een .xlsx-buffer en geef { rows, columns, sheet } terug. */
async function parseWorkbook(buffer) {
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(buffer);
  } catch {
    throw inv.bad('Kon het bestand niet lezen. Sla het op als .xlsx (Excel-werkmap) en probeer opnieuw.');
  }
  for (const ws of wb.worksheets) {
    // Zoek de koprij in de eerste 15 rijen.
    for (let r = 1; r <= Math.min(15, ws.rowCount); r++) {
      const row = ws.getRow(r);
      const map = {};
      row.eachCell({ includeEmpty: false }, (cell, col) => {
        const h = norm(cellText(cell));
        for (const [key, aliases] of Object.entries(HEADER_ALIASES)) {
          if (map[key] == null && aliases.includes(h)) map[key] = col;
        }
      });
      if (map.article_number != null) {
        const rows = [];
        for (let i = r + 1; i <= ws.rowCount; i++) {
          const rr = ws.getRow(i);
          const rec = { row: i };
          let any = false;
          for (const [key, col] of Object.entries(map)) {
            rec[key] = cellText(rr.getCell(col));
            if (rec[key]) any = true;
          }
          if (any) rows.push(rec);
        }
        return { sheet: ws.name, columns: Object.keys(map), rows };
      }
    }
  }
  throw inv.bad('Geen kolom "Artikelnummer" gevonden. Zorg voor een koprij met o.a. Artikelnummer, Benaming, Force element, Serienummer.');
}

function splitSerials(s) {
  return String(s || '').split(/[,;\n\r|]+/).map((x) => x.trim()).filter(Boolean);
}

/** Zoek of maak een locatiepad als "Stelling A / Plank 3" of "Stelling A > Plank 3". */
function findOrCreateLocationPath(db, pathText, stats) {
  const parts = String(pathText).split(/\s*(?:\/|>|›|\\)\s*/).map((p) => p.trim()).filter(Boolean);
  let parent = null;
  for (const name of parts) {
    const existing = db.prepare('SELECT id FROM locations WHERE name = ? COLLATE NOCASE AND parent_id IS ?').get(name, parent);
    if (existing) {
      parent = existing.id;
    } else {
      const r = db.prepare('INSERT INTO locations (name, type, parent_id) VALUES (?, ?, ?)').run(name, guessType(name), parent);
      parent = Number(r.lastInsertRowid);
      db.assignCode('locations', parent);
      stats.locationsCreated++;
    }
  }
  return parent;
}

function guessType(name) {
  const n = name.toLowerCase();
  if (n.startsWith('stelling')) return 'stelling';
  if (n.startsWith('plank') || n.startsWith('legplank')) return 'plank';
  if (n.startsWith('pallet')) return 'palletbox';
  if (n.startsWith('kast')) return 'kast';
  if (n.startsWith('vak') || n.startsWith('lade')) return 'vak';
  return 'overig';
}

/**
 * Verwerk geïmporteerde rijen. Met dryRun wordt alles teruggedraaid en krijg je alleen het overzicht.
 */
function applyImport(db, rows, { dryRun = true, userId = null, defaultLocationId = null } = {}) {
  const stats = {
    rows: rows.length, articlesCreated: 0, articlesUpdated: 0, serialsCreated: 0,
    quantityAdded: 0, locationsCreated: 0, skipped: 0, existingAdded: 0, feCreated: 0,
  };
  const perFe = new Map(); // naam -> aantal stuks
  const warnings = [];
  const warn = (row, msg) => { if (warnings.length < 200) warnings.push({ row, message: msg }); };

  // Groepeer per artikelnummer om te bepalen of een artikel serienummers heeft.
  const groups = new Map();
  for (const r of rows) {
    let nr = String(r.article_number || '').trim();
    if (!nr) { stats.skipped++; warn(r.row, 'Geen artikelnummer, rij overgeslagen'); continue; }
    // Als tekst opgeslagen met scheidingstekens (10.000.123.456 of 10000 123 456): alleen de cijfers.
    if (/^\d[\d .]*\d$/.test(nr) && /[ .]/.test(nr) && !inv.articleNumberOk(nr) && inv.articleNumberOk(nr.replace(/\D/g, ''))) nr = nr.replace(/\D/g, '');
    const key = nr.toLowerCase();
    if (!groups.has(key)) groups.set(key, { nr, rows: [] });
    groups.get(key).rows.push(r);
  }

  // Artikelnummers die niet het verwachte formaat hebben: één samenvattende waarschuwing.
  const odd = [...groups.values()].filter((g) => !inv.articleNumberOk(g.nr));
  stats.oddNumbers = odd.length;
  if (odd.length) {
    const list = odd.slice(0, 8).map((g) => `${g.nr} (rij ${g.rows[0].row})`).join(', ');
    warn(odd[0].rows[0].row, `${odd.length} artikelnummer${odd.length === 1 ? ' heeft' : 's hebben'} niet het verwachte formaat`
      + `${inv.ARTICLE_NUMBER_HINT ? ` (${inv.ARTICLE_NUMBER_HINT})` : ''}: ${list}${odd.length > 8 ? ', …' : ''}. Ze worden wel geïmporteerd; controleer op typefouten.`);
  }

  const existedBefore = new Set();
  const warnedAdd = new Set();
  db.exec('BEGIN IMMEDIATE');
  try {
    let fallbackLoc = defaultLocationId;
    const fallback = () => {
      if (fallbackLoc) return fallbackLoc;
      const ex = db.prepare('SELECT id FROM locations WHERE name = ? AND parent_id IS NULL').get(DEFAULT_LOCATION);
      if (ex) return (fallbackLoc = ex.id);
      const r = db.prepare("INSERT INTO locations (name, type, notes) VALUES (?, 'overig', ?)").run(DEFAULT_LOCATION, 'Aangemaakt door import voor artikelen zonder locatie');
      fallbackLoc = Number(r.lastInsertRowid);
      db.assignCode('locations', fallbackLoc);
      stats.locationsCreated++;
      return fallbackLoc;
    };
    const feCache = new Map();
    const feFor = (text) => {
      const n = String(text || '').trim();
      const k = n.toLowerCase();
      if (!feCache.has(k)) {
        const existed = !n || inv.feByName(db, n, { create: false }) != null;
        feCache.set(k, inv.feByName(db, n));
        if (!existed) stats.feCreated++;
      }
      return feCache.get(k);
    };
    const countFe = (text, q) => { const n = String(text || '').trim() || '(geen force element)'; perFe.set(n, (perFe.get(n) || 0) + q); };
    const locCache = new Map();
    const locFor = (text) => {
      if (!text) return fallback();
      const k = text.toLowerCase();
      if (!locCache.has(k)) locCache.set(k, findOrCreateLocationPath(db, text, stats));
      return locCache.get(k);
    };

    for (const { nr, rows: grp } of groups.values()) {
      const hasSerials = grp.some((r) => splitSerials(r.serial).length > 0);
      const name = grp.map((r) => r.name).find(Boolean) || '';
      const minStock = grp.map((r) => r.min_stock).find(Boolean);
      const unit = grp.map((r) => r.unit).find(Boolean);
      const names = new Set(grp.map((r) => r.name).filter(Boolean).map((s) => s.toLowerCase()));
      if (names.size > 1) warn(grp[0].row, `Artikel ${nr} heeft verschillende benamingen; "${name}" gebruikt`);

      let art = db.prepare('SELECT * FROM articles WHERE article_number = ?').get(nr);
      if (art) existedBefore.add(art.id);
      if (!art) {
        if (!name) warn(grp[0].row, `Artikel ${nr} heeft geen benaming`);
        const r = db.prepare(`INSERT INTO articles (article_number, name, min_stock, unit, serial_tracked)
          VALUES (?, ?, ?, ?, ?)`).run(nr, name || nr, Number.parseInt(minStock, 10) || 0, unit || 'st', hasSerials ? 1 : 0);
        const id = Number(r.lastInsertRowid);
        db.assignCode('articles', id);
        art = db.prepare('SELECT * FROM articles WHERE id = ?').get(id);
        stats.articlesCreated++;
      } else {
        const upd = {
          name: name || art.name,
          min_stock: minStock ? Number.parseInt(minStock, 10) || 0 : art.min_stock,
          unit: unit || art.unit,
        };
        let serialTracked = art.serial_tracked;
        if (hasSerials && !art.serial_tracked) {
          const bulk = db.prepare('SELECT COALESCE(SUM(quantity),0) q FROM stock WHERE article_id = ?').get(art.id).q;
          if (bulk > 0) warn(grp[0].row, `Artikel ${nr} heeft al bulkvoorraad (${bulk}); serienummers worden naast die voorraad niet meegeteld. Corrigeer dit handmatig.`);
          else serialTracked = 1;
        }
        db.prepare('UPDATE articles SET name = ?, min_stock = ?, unit = ?, serial_tracked = ? WHERE id = ?')
          .run(upd.name, upd.min_stock, upd.unit, serialTracked, art.id);
        art = { ...art, ...upd, serial_tracked: serialTracked };
        stats.articlesUpdated++;
      }

      for (const r of grp) {
        const serials = splitSerials(r.serial);
        const loc = locFor(r.location);
        const fe = feFor(r.force_element);
        if (art.serial_tracked) {
          if (!serials.length) { stats.skipped++; warn(r.row, `Artikel ${nr} gebruikt serienummers, maar deze rij heeft er geen; overgeslagen`); continue; }
          const qty = Number.parseInt(r.quantity, 10);
          if (qty && qty !== serials.length) warn(r.row, `Aantal (${qty}) komt niet overeen met het aantal serienummers (${serials.length}); serienummers gebruikt`);
          for (const sn of serials) {
            const ex = db.prepare('SELECT id FROM serial_items WHERE article_id = ? AND serial_number = ?').get(art.id, sn);
            if (ex) { stats.skipped++; warn(r.row, `Serienummer ${sn} van ${nr} bestaat al; overgeslagen`); continue; }
            const id = inv.createSerial(db, art.id, sn, loc, fe);
            inv.logMovement(db, { userId, type: 'import', articleId: art.id, serialItemId: id, toLocationId: loc, quantity: 1, feId: fe, note: `Excel-import rij ${r.row}` });
            stats.serialsCreated++;
            countFe(r.force_element, 1);
          }
        } else {
          let qty = 1;
          if (r.quantity !== undefined && r.quantity !== '') {
            qty = Number.parseInt(r.quantity, 10);
            if (!Number.isFinite(qty) || qty < 0) { stats.skipped++; warn(r.row, `Ongeldig aantal "${r.quantity}"; overgeslagen`); continue; }
          }
          if (qty === 0) continue;
          if (existedBefore.has(art.id) && !warnedAdd.has(art.id)) {
            warnedAdd.add(art.id);
            stats.existingAdded++;
            warn(r.row, `Artikel ${nr} bestond al; de aantallen uit het bestand worden opgeteld bij de huidige voorraad`);
          }
          inv.setStock(db, art.id, loc, fe, inv.stockQty(db, art.id, loc, fe) + qty);
          inv.logMovement(db, { userId, type: 'import', articleId: art.id, toLocationId: loc, quantity: qty, feId: fe, note: `Excel-import rij ${r.row}` });
          stats.quantityAdded += qty;
          countFe(r.force_element, qty);
        }
      }
    }
    db.exec(dryRun ? 'ROLLBACK' : 'COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  stats.perFe = [...perFe].map(([name, units]) => ({ name, units })).sort((a, b) => a.name.localeCompare(b.name, 'nl', { numeric: true }));
  return { stats, warnings, dryRun };
}

// ---------------------------------------------------------------- export

function styleHeader(ws) {
  ws.getRow(1).font = { bold: true };
  ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE5E7EB' } };
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: ws.columnCount } };
}

async function exportWorkbook(db, { includeHistory = true } = {}) {
  const paths = inv.locationPaths(db);
  const fes = db.prepare('SELECT id, name FROM force_elements').all();
  const feName = new Map([[0, ''], ...fes.map((f) => [f.id, f.name])]);
  const byName = (x, y) => x.localeCompare(y, 'nl', { numeric: true });
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Warehouse-system';
  wb.created = new Date();

  // Voorraad per (artikel, locatie, force element): bulk en stuks op voorraad samen.
  const bulk = db.prepare(`SELECT a.article_number, a.name, st.fe_id, st.location_id, st.quantity
    FROM stock st JOIN articles a ON a.id = st.article_id`).all();
  const sers = db.prepare(`SELECT a.article_number, a.name, s.fe_id, s.location_id, s.serial_number, s.status, s.issued_to
    FROM serial_items s JOIN articles a ON a.id = s.article_id ORDER BY a.article_number, s.serial_number`).all();
  const feOfArticle = new Map(); // artikelnummer -> Set(namen)
  const note = (nr, fe) => { if (!feOfArticle.has(nr)) feOfArticle.set(nr, new Set()); if (fe) feOfArticle.get(nr).add(feName.get(fe)); };
  bulk.forEach((r) => note(r.article_number, r.fe_id));
  sers.filter((r) => r.status === 'op_voorraad').forEach((r) => note(r.article_number, r.fe_id));

  const arts = db.prepare(`SELECT a.*, ${inv.TOTAL_SQL} AS total FROM articles a ORDER BY a.article_number`).all();
  const ws1 = wb.addWorksheet('Artikelen');
  ws1.columns = [
    { header: 'Artikelnummer', key: 'article_number', width: 18 },
    { header: 'Benaming', key: 'name', width: 40 },
    { header: 'Force elements', key: 'fes', width: 30 },
    { header: 'Totaal', key: 'total', width: 10 },
    { header: 'Eenheid', key: 'unit', width: 9 },
    { header: 'Minimum', key: 'min_stock', width: 10 },
    { header: 'Onder minimum', key: 'below', width: 15 },
    { header: 'Serienummers', key: 'serial', width: 13 },
    { header: 'QR-code', key: 'code', width: 10 },
  ];
  for (const a of arts) {
    ws1.addRow({ ...a, fes: [...(feOfArticle.get(a.article_number) || [])].sort(byName).join(', '),
      serial: a.serial_tracked ? 'ja' : 'nee', below: a.min_stock > 0 && a.total < a.min_stock ? 'JA' : '' });
  }
  styleHeader(ws1);

  const ws2 = wb.addWorksheet('Voorraad per locatie');
  ws2.columns = [
    { header: 'Artikelnummer', key: 'article_number', width: 18 },
    { header: 'Benaming', key: 'name', width: 40 },
    { header: 'Force element', key: 'force_element', width: 18 },
    { header: 'Locatie', key: 'location', width: 40 },
    { header: 'Aantal', key: 'quantity', width: 10 },
    { header: 'Serienummer', key: 'serial_number', width: 22 },
  ];
  const rows2 = [
    ...bulk.map((r) => ({ ...r, force_element: feName.get(r.fe_id) || '', location: paths.get(r.location_id) || '' })),
    ...sers.filter((s) => s.status === 'op_voorraad').map((r) => ({ ...r, force_element: feName.get(r.fe_id) || '', quantity: 1, location: paths.get(r.location_id) || '' })),
  ].sort((x, y) => x.article_number.localeCompare(y.article_number) || byName(x.force_element, y.force_element) || byName(x.location, y.location));
  for (const r of rows2) ws2.addRow(r);
  styleHeader(ws2);

  // Vergelijking: per artikel het aantal per force element naast elkaar.
  const feCols = fes.slice().sort((a, b) => byName(a.name, b.name));
  const hasNone = rows2.some((r) => !r.fe_id);
  const ws6 = wb.addWorksheet('Per force element');
  ws6.columns = [
    { header: 'Artikelnummer', key: 'article_number', width: 18 },
    { header: 'Benaming', key: 'name', width: 40 },
    ...feCols.map((f) => ({ header: f.name, key: `fe${f.id}`, width: Math.max(10, f.name.length + 2) })),
    ...(hasNone ? [{ header: '(geen)', key: 'fe0', width: 9 }] : []),
    { header: 'Totaal', key: 'total', width: 9 },
  ];
  const matrix = new Map();
  for (const r of rows2) {
    if (!matrix.has(r.article_number)) matrix.set(r.article_number, { article_number: r.article_number, name: r.name, total: 0 });
    const m = matrix.get(r.article_number);
    m[`fe${r.fe_id}`] = (m[`fe${r.fe_id}`] || 0) + r.quantity;
    m.total += r.quantity;
  }
  for (const m of [...matrix.values()].sort((x, y) => x.article_number.localeCompare(y.article_number))) {
    for (const f of feCols) m[`fe${f.id}`] ??= 0;
    ws6.addRow(m);
  }
  styleHeader(ws6);

  const ws3 = wb.addWorksheet('Serienummers');
  ws3.columns = [
    { header: 'Artikelnummer', key: 'article_number', width: 18 },
    { header: 'Benaming', key: 'name', width: 40 },
    { header: 'Force element', key: 'force_element', width: 18 },
    { header: 'Serienummer', key: 'serial_number', width: 22 },
    { header: 'Status', key: 'status', width: 14 },
    { header: 'Locatie', key: 'location', width: 40 },
    { header: 'Uitgegeven aan', key: 'issued_to', width: 22 },
  ];
  for (const r of sers) ws3.addRow({ ...r, force_element: feName.get(r.fe_id) || '', status: r.status.replace('_', ' '), location: paths.get(r.location_id) || '' });
  styleHeader(ws3);

  const ws4 = wb.addWorksheet('Locaties');
  ws4.columns = [
    { header: 'Locatie', key: 'path', width: 45 },
    { header: 'Type', key: 'type', width: 12 },
    { header: 'QR-code', key: 'code', width: 10 },
    { header: 'Opmerking', key: 'notes', width: 30 },
  ];
  const locs = db.prepare('SELECT * FROM locations').all().map((l) => ({ ...l, path: paths.get(l.id) }));
  locs.sort((a, b) => byName(a.path, b.path));
  for (const l of locs) ws4.addRow(l);
  styleHeader(ws4);

  if (includeHistory) {
    const ws5 = wb.addWorksheet('Historie');
    ws5.columns = [
      { header: 'Datum/tijd (UTC)', key: 'created_at', width: 20 },
      { header: 'Type', key: 'type', width: 13 },
      { header: 'Artikelnummer', key: 'article_number', width: 18 },
      { header: 'Benaming', key: 'name', width: 35 },
      { header: 'Serienummer', key: 'serial_number', width: 20 },
      { header: 'Force element', key: 'fe', width: 18 },
      { header: 'Van', key: 'from', width: 32 },
      { header: 'Naar', key: 'to', width: 32 },
      { header: 'Aantal', key: 'quantity', width: 9 },
      { header: 'Gebruiker', key: 'username', width: 15 },
      { header: 'Opmerking', key: 'note', width: 40 },
    ];
    const hist = db.prepare(`SELECT m.*, a.article_number, a.name, s.serial_number, u.username
      FROM movements m LEFT JOIN articles a ON a.id = m.article_id
      LEFT JOIN serial_items s ON s.id = m.serial_item_id LEFT JOIN users u ON u.id = m.user_id
      ORDER BY m.id DESC LIMIT 50000`).all();
    for (const h of hist) {
      const fe = feName.get(h.fe_id) || '';
      ws5.addRow({ ...h, fe: h.to_fe_id != null ? `${fe || '(geen)'} → ${feName.get(h.to_fe_id) || '(geen)'}` : fe,
        from: paths.get(h.from_location_id) || '', to: paths.get(h.to_location_id) || '' });
    }
    styleHeader(ws5);
  }

  return wb.xlsx.writeBuffer();
}

/** Leeg voorbeeldbestand voor de import. */
async function templateWorkbook() {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Import');
  ws.columns = [
    { header: 'Artikelnummer', width: 18 },
    { header: 'Benaming', width: 40 },
    { header: 'Force element', width: 18 },
    { header: 'Serienummer', width: 22 },
    { header: 'Aantal', width: 9 },
    { header: 'Locatie', width: 35 },
    { header: 'Minimum', width: 10 },
  ];
  ws.addRow(['10000123456', 'Voorbeeld bulkartikel', 'Groep 1', '', 25, 'Stelling A / Plank 1', 5]);
  ws.addRow(['20000654321', 'Voorbeeld met serienummer', 'Groep 1', 'SN-0001', '', 'Kast 1 / Plank 2', '']);
  ws.addRow(['20000654321', 'Voorbeeld met serienummer', 'Groep 1', 'SN-0002', '', 'Kast 1 / Plank 2', '']);
  styleHeader(ws);
  const notes = wb.addWorksheet('Uitleg');
  [
    'Alleen de kolom Artikelnummer is verplicht. Kolomvolgorde maakt niet uit.',
    'Dubbele artikelnummers zijn prima: elke rij telt op bij hetzelfde artikel.',
    'Serienummer: één per rij, of meerdere gescheiden door komma of puntkomma. Een artikel met serienummers wordt per stuk gevolgd.',
    'Aantal: alleen voor artikelen zonder serienummer. Leeg = 1 per rij.',
    'Locatie: pad met / ertussen, bijv. "Stelling A / Plank 3 / Palletbox 2". Ontbrekende locaties worden aangemaakt. Leeg = "Nog in te delen".',
    'Minimum: minimumvoorraad voor een melding (optioneel).',
    'Force element: de set materiaal waar de regel bij hoort. Hetzelfde artikelnummer mag bij meerdere force elements staan; de voorraad blijft per force element gescheiden. Nieuwe force elements worden aangemaakt.',
  ].forEach((t) => notes.addRow([t]));
  notes.getColumn(1).width = 120;
  return wb.xlsx.writeBuffer();
}

module.exports = { parseWorkbook, applyImport, exportWorkbook, templateWorkbook, splitSerials, DEFAULT_LOCATION };
