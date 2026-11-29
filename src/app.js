'use strict';
const path = require('node:path');
const express = require('express');
const auth = require('./auth');
const inv = require('./inventory');
const excel = require('./excel');
const labels = require('./labels');
const stocktake = require('./stocktake');
const QRCode = require('qrcode');

const LOCATION_TYPES = ['ruimte', 'stelling', 'plank', 'palletbox', 'kast', 'vak', 'overig'];

function createApp(db) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 'loopback');
  app.use(express.json({ limit: '2mb' }));
  app.use(auth.loadUser(db));

  const r = express.Router();
  const lezer = auth.requireRole('lezer');
  const gebruiker = auth.requireRole('gebruiker');
  const beheerder = auth.requireRole('beheerder');
  const admin = auth.requireRole('admin');
  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
  const str = (v, max = 500) => String(v ?? '').trim().slice(0, max);
  const idOrNull = (v) => (v === null || v === undefined || v === '' ? null : Number(v));

  // ------------------------------------------------------------ inloggen
  const userCount = () => db.prepare('SELECT COUNT(*) n FROM users').get().n;

  r.get('/setup-status', (_req, res) => res.json({ needsSetup: userCount() === 0 }));

  r.post('/setup', (req, res) => {
    if (userCount() > 0) throw inv.bad('Er bestaat al een beheerder');
    const username = str(req.body.username, 50);
    const password = String(req.body.password || '');
    if (!username || password.length < 8) throw inv.bad('Gebruikersnaam en een wachtwoord van minstens 8 tekens zijn nodig');
    const id = Number(db.prepare("INSERT INTO users (username, display_name, password_hash, role) VALUES (?, ?, ?, 'admin')")
      .run(username, str(req.body.displayName, 80) || username, auth.hashPassword(password)).lastInsertRowid);
    const token = auth.createSession(db, id);
    res.setHeader('Set-Cookie', auth.sessionCookie(token, req));
    res.json({ ok: true });
  });

  const attempts = new Map();
  r.post('/login', (req, res) => {
    const key = req.ip;
    const a = attempts.get(key) || { n: 0, until: 0 };
    if (a.until > Date.now()) return res.status(429).json({ error: 'Te veel pogingen, wacht een minuut' });
    const u = db.prepare('SELECT * FROM users WHERE username = ? AND active = 1').get(str(req.body.username, 50));
    if (!u || !auth.verifyPassword(String(req.body.password || ''), u.password_hash)) {
      a.n++;
      if (a.n >= 8) { a.until = Date.now() + 60_000; a.n = 0; }
      attempts.set(key, a);
      return res.status(401).json({ error: 'Onjuiste gebruikersnaam of wachtwoord' });
    }
    attempts.delete(key);
    const token = auth.createSession(db, u.id);
    res.setHeader('Set-Cookie', auth.sessionCookie(token, req));
    res.json({ ok: true });
  });

  r.post('/logout', (req, res) => {
    if (req.sessionToken) db.prepare('DELETE FROM sessions WHERE token = ?').run(req.sessionToken);
    res.setHeader('Set-Cookie', auth.clearCookie());
    res.json({ ok: true });
  });

  r.get('/me', lezer, (req, res) => res.json({ ...req.user, articleNumber: { pattern: inv.ARTICLE_NUMBER_PATTERN, hint: inv.ARTICLE_NUMBER_HINT } }));

  r.post('/me/password', lezer, (req, res) => {
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    if (!auth.verifyPassword(String(req.body.current || ''), u.password_hash)) throw inv.bad('Huidig wachtwoord klopt niet');
    const pw = String(req.body.password || '');
    if (pw.length < 8) throw inv.bad('Nieuw wachtwoord moet minstens 8 tekens zijn');
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(auth.hashPassword(pw), u.id);
    db.prepare('DELETE FROM sessions WHERE user_id = ? AND token != ?').run(u.id, req.sessionToken);
    res.json({ ok: true });
  });

  // ------------------------------------------------------------ gebruikers
  const userFes = db.prepare('SELECT fe_id FROM user_force_elements WHERE user_id = ?');
  r.get('/users', admin, (_req, res) => {
    res.json(db.prepare('SELECT id, username, display_name, role, active, created_at FROM users ORDER BY username').all()
      .map((u) => ({ ...u, fes: userFes.all(u.id).map((x) => x.fe_id), manages: db.prepare('SELECT id FROM force_elements WHERE manager_id = ?').all(u.id).map((x) => x.id) })));
  });

  /** Maak een gebruiker beheerder van deze force elements (elk force element heeft er één). */
  function setUserManages(userId, role, feIds) {
    if (!Array.isArray(feIds)) return;
    const ids = [...new Set(feIds.map(Number).filter(Boolean))];
    if (ids.length && role === 'lezer') throw inv.bad('Een lezer kan geen beheerder van een force element zijn');
    for (const id of ids) inv.feIdOf(db, id);
    db.prepare('UPDATE force_elements SET manager_id = NULL WHERE manager_id = ?').run(userId);
    for (const id of ids) db.prepare('UPDATE force_elements SET manager_id = ? WHERE id = ?').run(userId, id);
  }

  /** Zet de force elements waarin een gebruiker mag werken (leeg = alle). */
  function setUserFes(userId, feIds) {
    if (!Array.isArray(feIds)) return;
    const ids = [...new Set(feIds.map(Number).filter(Boolean))];
    for (const id of ids) inv.feIdOf(db, id);
    db.prepare('DELETE FROM user_force_elements WHERE user_id = ?').run(userId);
    const ins = db.prepare('INSERT INTO user_force_elements (user_id, fe_id) VALUES (?, ?)');
    for (const id of ids) ins.run(userId, id);
  }

  r.post('/users', admin, (req, res) => {
    const username = str(req.body.username, 50);
    const role = str(req.body.role);
    const pw = String(req.body.password || '');
    if (!username) throw inv.bad('Gebruikersnaam is verplicht');
    if (!auth.ROLES.includes(role)) throw inv.bad('Ongeldige rol');
    if (pw.length < 8) throw inv.bad('Wachtwoord moet minstens 8 tekens zijn');
    if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(username)) throw inv.bad('Gebruikersnaam bestaat al');
    const id = db.prepare('INSERT INTO users (username, display_name, password_hash, role) VALUES (?, ?, ?, ?)')
      .run(username, str(req.body.displayName, 80) || username, auth.hashPassword(pw), role).lastInsertRowid;
    setUserFes(Number(id), req.body.feIds);
    setUserManages(Number(id), role, req.body.manages);
    res.json({ id: Number(id) });
  });

  r.put('/users/:id', admin, (req, res) => {
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
    if (!u) throw inv.notFound('Gebruiker niet gevonden');
    const role = req.body.role != null ? str(req.body.role) : u.role;
    if (!auth.ROLES.includes(role)) throw inv.bad('Ongeldige rol');
    const active = req.body.active != null ? (req.body.active ? 1 : 0) : u.active;
    if (u.id === req.user.id && (role !== 'admin' || !active)) throw inv.bad('Je kunt je eigen beheerdersrechten niet intrekken');
    db.prepare('UPDATE users SET display_name = ?, role = ?, active = ? WHERE id = ?')
      .run(req.body.displayName != null ? str(req.body.displayName, 80) : u.display_name, role, active, u.id);
    if (req.body.password) {
      if (String(req.body.password).length < 8) throw inv.bad('Wachtwoord moet minstens 8 tekens zijn');
      db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(auth.hashPassword(String(req.body.password)), u.id);
    }
    setUserFes(u.id, req.body.feIds);
    setUserManages(u.id, role, req.body.manages);
    if (role === 'lezer') db.prepare('UPDATE force_elements SET manager_id = NULL WHERE manager_id = ?').run(u.id);
    if (!active || req.body.password) db.prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id);
    res.json({ ok: true });
  });

  // ------------------------------------------------------------ overzicht
  r.get('/dashboard', lezer, (req, res) => {
    const paths = inv.locationPaths(db);
    const counts = {
      articles: db.prepare('SELECT COUNT(*) n FROM articles').get().n,
      locations: db.prepare(`SELECT COUNT(*) n FROM locations WHERE NOT (parent_id IS NULL AND name = '${inv.ISSUED_LOCATION}')`).get().n,
      onderweg: db.prepare(`SELECT COALESCE(SUM(st.quantity),0) n FROM stock st JOIN locations l ON l.id = st.location_id WHERE l.parent_id IS NULL AND l.name = '${inv.ISSUED_LOCATION}'`).get().n
        + db.prepare(`SELECT COUNT(*) n FROM serial_items s JOIN locations l ON l.id = s.location_id WHERE s.status = 'op_voorraad' AND l.parent_id IS NULL AND l.name = '${inv.ISSUED_LOCATION}'`).get().n,
      bulkUnits: db.prepare('SELECT COALESCE(SUM(quantity),0) n FROM stock').get().n,
      serialsInStock: db.prepare("SELECT COUNT(*) n FROM serial_items WHERE status = 'op_voorraad'").get().n,
      serialsIssued: db.prepare("SELECT COUNT(*) n FROM serial_items WHERE status = 'uitgegeven'").get().n,
    };
    const low = db.prepare(`SELECT * FROM (SELECT a.id, a.article_number, a.name, a.min_stock, ${inv.TOTAL_SQL} AS total
      FROM articles a WHERE a.min_stock > 0) WHERE total < min_stock ORDER BY (total * 1.0 / min_stock), article_number LIMIT 100`).all();
    const recent = movementsQuery({ limit: 15 }).map((m) => withPaths(m, paths));
    // Onder de norm, per force element
    const fen = feNames();
    const belowNorm = normStatus().filter((x) => x.have < x.norm).map((x) => ({ ...x, fe: fen.get(x.fe_id) || '' }))
      .sort((x, y) => x.fe.localeCompare(y.fe, 'nl', { numeric: true }) || (x.have / x.norm) - (y.have / y.norm));
    // Afgewezen zendingen (14 dagen) voor de force elements van deze gebruiker (magazijnbeheerder: alle)
    const mine = isBoss(req) ? null : new Set([...(req.user.managedFes || []), ...(req.user.fes || [])]);
    const rejected = db.prepare(`SELECT m.id, m.created_at, m.quantity, m.fe_id, m.to_fe_id, m.note, m.to_location_id, a.id AS article_id, a.article_number, a.name, s.serial_number,
        COALESCE(NULLIF(u.display_name, ''), u.username) AS username
      FROM movements m JOIN articles a ON a.id = m.article_id LEFT JOIN serial_items s ON s.id = m.serial_item_id LEFT JOIN users u ON u.id = m.user_id
      WHERE m.type = 'verplaatsing' AND m.note LIKE 'Afgewezen%' AND m.created_at >= datetime('now', '-14 days') ORDER BY m.id DESC LIMIT 30`).all()
      .filter((m) => !mine || mine.has(m.to_fe_id))
      .map((m) => ({ ...m, by_fe: fen.get(m.fe_id) || '', to_fe: fen.get(m.to_fe_id) || '', location: paths.get(m.to_location_id) || '' }));
    res.json({ counts, low, belowNorm, rejected, recent });
  });

  // ------------------------------------------------------------ artikelen
  // ------------------------------------------------------------ force elements
  const FE_STATS = `
    (SELECT COUNT(*) FROM (SELECT article_id FROM stock WHERE fe_id = f.id
       UNION SELECT article_id FROM serial_items WHERE fe_id = f.id AND status = 'op_voorraad')) AS articles,
    (SELECT COALESCE(SUM(quantity),0) FROM stock WHERE fe_id = f.id)
      + (SELECT COUNT(*) FROM serial_items WHERE fe_id = f.id AND status = 'op_voorraad') AS units,
    (SELECT COUNT(*) FROM serial_items WHERE fe_id = f.id AND status = 'uitgegeven') AS issued`;
  r.get('/force-elements', lezer, (_req, res) => {
    const rows = db.prepare(`SELECT f.*, ${FE_STATS},
        (SELECT COALESCE(NULLIF(u.display_name, ''), u.username) FROM users u WHERE u.id = f.manager_id) AS manager,
        (SELECT COALESCE(SUM(st.quantity), 0) FROM stock st JOIN locations l ON l.id = st.location_id WHERE st.fe_id = f.id AND l.parent_id IS NULL AND l.name = '${inv.ISSUED_LOCATION}')
          + (SELECT COUNT(*) FROM serial_items s JOIN locations l ON l.id = s.location_id WHERE s.fe_id = f.id AND s.status = 'op_voorraad' AND l.parent_id IS NULL AND l.name = '${inv.ISSUED_LOCATION}') AS incoming
      FROM force_elements f`).all()
      .sort((a, b) => a.name.localeCompare(b.name, 'nl', { numeric: true }));
    const none = db.prepare(`SELECT 0 AS id, '' AS name, ${FE_STATS.replace(/f\.id/g, '0')}`).get();
    res.json({ rows, none });
  });

  /** Beheerder van een force element: een actieve gebruiker die mag muteren (geen lezer). */
  const managerOf = (v) => {
    const id = idOrNull(v);
    if (!id) return null;
    const u = db.prepare('SELECT role, active FROM users WHERE id = ?').get(id);
    if (!u || !u.active) throw inv.bad('Gebruiker niet gevonden');
    if (u.role === 'lezer') throw inv.bad('Een lezer kan geen beheerder van een force element zijn. Geef hem eerst de rol Gebruiker.');
    return id;
  };
  r.get('/users/options', beheerder, (_req, res) => {
    res.json(db.prepare("SELECT id, username, display_name, role FROM users WHERE active = 1 AND role != 'lezer' ORDER BY COALESCE(NULLIF(display_name, ''), username)").all());
  });

  r.post('/force-elements', beheerder, (req, res) => {
    const name = str(req.body.name, 100);
    if (!name) throw inv.bad('Naam is verplicht');
    if (db.prepare('SELECT 1 FROM force_elements WHERE name = ?').get(name)) throw inv.bad('Dit force element bestaat al');
    const id = Number(db.prepare('INSERT INTO force_elements (name, notes, manager_id) VALUES (?, ?, ?)').run(name, str(req.body.notes, 1000), managerOf(req.body.manager_id)).lastInsertRowid);
    ensureFeRecipients();
    res.json({ id });
  });

  r.put('/force-elements/:id', beheerder, (req, res) => {
    const id = inv.feIdOf(db, req.params.id);
    if (!id) throw inv.notFound('Force element niet gevonden');
    const f = db.prepare('SELECT * FROM force_elements WHERE id = ?').get(id);
    const name = req.body.name != null ? str(req.body.name, 100) : f.name;
    if (!name) throw inv.bad('Naam is verplicht');
    if (db.prepare('SELECT 1 FROM force_elements WHERE name = ? AND id != ?').get(name, id)) throw inv.bad('Dit force element bestaat al');
    db.tx(() => {
      db.prepare('UPDATE force_elements SET name = ?, notes = ?, manager_id = ? WHERE id = ?')
        .run(name, req.body.notes != null ? str(req.body.notes, 1000) : f.notes, req.body.manager_id !== undefined ? managerOf(req.body.manager_id) : f.manager_id, id);
      if (name !== f.name && !db.prepare('SELECT 1 FROM recipients WHERE name = ? AND name != ?').get(name, f.name)) {
        // De ontvanger met dezelfde naam gaat mee, met uitgegeven spullen en historie
        db.prepare("UPDATE recipients SET name = ? WHERE name = ? AND kind = 'force element'").run(name, f.name);
        db.prepare("UPDATE serial_items SET issued_to = ? WHERE status = 'uitgegeven' AND issued_to = ? COLLATE NOCASE").run(name, f.name);
        db.prepare('UPDATE movements SET issued_to = ? WHERE issued_to = ? COLLATE NOCASE').run(name, f.name);
      }
    });
    ensureFeRecipients();
    res.json({ ok: true });
  });

  r.delete('/force-elements/:id', beheerder, (req, res) => {
    const id = inv.feIdOf(db, req.params.id);
    if (!id) throw inv.notFound('Force element niet gevonden');
    const used = db.prepare('SELECT COUNT(*) n FROM stock WHERE fe_id = ?').get(id).n
      + db.prepare("SELECT COUNT(*) n FROM serial_items WHERE fe_id = ? AND status != 'afgeschreven'").get(id).n;
    if (used) throw inv.bad('Dit force element heeft nog voorraad of serienummers');
    db.prepare('DELETE FROM force_elements WHERE id = ?').run(id);
    res.json({ ok: true });
  });

  // ------------------------------------------------------------ ontvangers (aan wie wordt uitgegeven)
  const KINDS = ['force element', 'persoon', 'ploeg', 'eenheid', 'overig'];
  /** Elk force element is ook een ontvanger (met eigen QR-code), want uitgeven gaat vaak naar een ander force element. */
  const ensureFeRecipients = () => {
    const missing = db.prepare("SELECT name FROM force_elements f WHERE NOT EXISTS (SELECT 1 FROM recipients r WHERE r.name = f.name)").all();
    if (!missing.length) return;
    db.tx(() => {
      for (const f of missing) {
        const nid = Number(db.prepare("INSERT INTO recipients (name, kind) VALUES (?, 'force element')").run(f.name).lastInsertRowid);
        db.assignCode('recipients', nid);
      }
    });
  };
  const recipientOf = (id) => {
    const p = db.prepare('SELECT * FROM recipients WHERE id = ?').get(Number(id));
    if (!p) throw inv.notFound('Ontvanger niet gevonden');
    return p;
  };
  const recipientDetail = (id) => {
    const p = recipientOf(id);
    const fen = feNames();
    p.serials = db.prepare(`SELECT s.id, s.serial_number, s.fe_id, a.id AS article_id, a.article_number, a.name FROM serial_items s
      JOIN articles a ON a.id = s.article_id WHERE s.status = 'uitgegeven' AND s.issued_to = ? COLLATE NOCASE ORDER BY a.article_number, s.serial_number`).all(p.name)
      .map((x) => ({ ...x, fe: fen.get(x.fe_id) || '' }));
    const fe = p.kind === 'force element' ? db.prepare('SELECT id FROM force_elements WHERE name = ?').get(p.name) : null;
    if (fe) {
      // Force element: wat er aan dit force element is uitgegeven en nog op "Uitgegeven" ligt
      const out = db.prepare('SELECT id FROM locations WHERE parent_id IS NULL AND name = ? COLLATE NOCASE').get(inv.ISSUED_LOCATION);
      p.fe_id = fe.id;
      p.serials = out ? db.prepare(`SELECT s.id, s.serial_number, s.fe_id, a.id AS article_id, a.article_number, a.name FROM serial_items s
        JOIN articles a ON a.id = s.article_id WHERE s.status = 'op_voorraad' AND s.location_id = ? AND s.fe_id = ? ORDER BY a.article_number, s.serial_number`).all(out.id, fe.id)
        .map((x) => ({ ...x, fe: p.name })) : [];
      p.totals = out ? db.prepare(`SELECT a.id AS article_id, a.article_number, a.name, a.unit, st.quantity, (SELECT MAX(created_at) FROM movements m WHERE m.article_id = a.id AND m.type = 'uitgifte' AND m.to_fe_id = ?) AS last
        FROM stock st JOIN articles a ON a.id = st.article_id WHERE st.location_id = ? AND st.fe_id = ? AND st.quantity > 0 ORDER BY a.article_number`).all(fe.id, out.id, fe.id) : [];
      return p;
    }
    // In bezit zonder serienummer: uitgegeven min retour
    p.totals = db.prepare(`SELECT a.id AS article_id, a.article_number, a.name, a.unit,
        SUM(CASE WHEN m.type = 'uitgifte' THEN m.quantity ELSE -m.quantity END) AS quantity, MAX(m.created_at) AS last FROM movements m
      JOIN articles a ON a.id = m.article_id WHERE m.type IN ('uitgifte','retour') AND m.issued_to = ? COLLATE NOCASE AND m.serial_item_id IS NULL AND m.to_fe_id IS NULL
      GROUP BY a.id HAVING quantity > 0 ORDER BY last DESC`).all(p.name);
    return p;
  };
  r.get('/recipients', lezer, (_req, res) => {
    ensureFeRecipients();
    const rows = db.prepare(`SELECT p.*,
      (SELECT COUNT(*) FROM serial_items s WHERE s.status = 'uitgegeven' AND s.issued_to = p.name COLLATE NOCASE) AS serials_out,
      (SELECT COUNT(*) FROM movements m WHERE m.type = 'uitgifte' AND m.issued_to = p.name COLLATE NOCASE) AS issues
      FROM recipients p`).all().sort((a, b) => a.name.localeCompare(b.name, 'nl', { numeric: true }));
    // Namen uit eerdere uitgiftes die nog geen ontvanger zijn
    const unknown = db.prepare(`SELECT issued_to AS name, COUNT(*) AS issues FROM movements
      WHERE type = 'uitgifte' AND issued_to != '' AND NOT EXISTS (SELECT 1 FROM recipients r WHERE r.name = movements.issued_to)
      GROUP BY issued_to COLLATE NOCASE ORDER BY issues DESC LIMIT 50`).all();
    res.json({ rows, unknown, kinds: KINDS });
  });
  r.get('/recipients/:id', lezer, (req, res) => res.json(recipientDetail(req.params.id)));
  const recipientBody = (req, old = {}) => {
    const name = req.body.name != null ? str(req.body.name, 120) : old.name;
    if (!name) throw inv.bad('Naam is verplicht');
    const kind = KINDS.includes(req.body.kind) ? req.body.kind : (old.kind || 'persoon');
    return { name, kind, notes: req.body.notes != null ? str(req.body.notes, 500) : (old.notes || ''), active: req.body.active != null ? (req.body.active ? 1 : 0) : (old.active ?? 1) };
  };
  r.post('/recipients', beheerder, (req, res) => {
    const b = recipientBody(req);
    if (db.prepare('SELECT 1 FROM recipients WHERE name = ?').get(b.name)) throw inv.bad('Deze ontvanger bestaat al');
    const id = db.tx(() => {
      const nid = Number(db.prepare('INSERT INTO recipients (name, kind, notes, active) VALUES (?, ?, ?, ?)').run(b.name, b.kind, b.notes, b.active).lastInsertRowid);
      db.assignCode('recipients', nid);
      return nid;
    });
    res.json({ id });
  });
  r.put('/recipients/:id', beheerder, (req, res) => {
    const p = recipientOf(req.params.id);
    const b = recipientBody(req, p);
    if (db.prepare('SELECT 1 FROM recipients WHERE name = ? AND id != ?').get(b.name, p.id)) throw inv.bad('Deze ontvanger bestaat al');
    db.tx(() => {
      db.prepare('UPDATE recipients SET name = ?, kind = ?, notes = ?, active = ? WHERE id = ?').run(b.name, b.kind, b.notes, b.active, p.id);
      if (b.name !== p.name) {
        // Naam aangepast: uitgegeven spullen en historie volgen mee
        db.prepare("UPDATE serial_items SET issued_to = ? WHERE status = 'uitgegeven' AND issued_to = ? COLLATE NOCASE").run(b.name, p.name);
        db.prepare("UPDATE movements SET issued_to = ? WHERE issued_to = ? COLLATE NOCASE").run(b.name, p.name);
      }
    });
    res.json({ ok: true });
  });
  r.delete('/recipients/:id', beheerder, (req, res) => {
    const p = recipientOf(req.params.id);
    const out = db.prepare("SELECT COUNT(*) n FROM serial_items WHERE status = 'uitgegeven' AND issued_to = ? COLLATE NOCASE").get(p.name).n;
    if (out) throw inv.bad(`${p.name} heeft nog ${out} serienummer${out === 1 ? '' : 's'} in bezit. Zet de ontvanger op inactief in plaats van verwijderen.`);
    db.prepare('DELETE FROM recipients WHERE id = ?').run(p.id);
    res.json({ ok: true });
  });

  /**
   * Vergelijk force elements: per artikel het aantal in elk gekozen force element.
   * ids=1,2,3 (leeg = alle). Alleen artikelen die in minstens één ervan voorkomen.
   */
  /** Per (artikel, force element) met een norm: wat er is (alle plekken, ook Onderweg) tegenover de norm. */
  function normStatus() {
    return db.prepare(`SELECT n.article_id, n.fe_id, n.quantity AS norm, a.article_number, a.name, a.unit,
        (SELECT COALESCE(SUM(quantity),0) FROM stock st WHERE st.article_id = n.article_id AND st.fe_id = n.fe_id)
        + (SELECT COUNT(*) FROM serial_items s WHERE s.article_id = n.article_id AND s.fe_id = n.fe_id AND s.status = 'op_voorraad') AS have
      FROM fe_norms n JOIN articles a ON a.id = n.article_id WHERE n.quantity > 0`).all();
  }

  r.get('/force-elements/compare', lezer, (req, res) => {
    let fes = db.prepare('SELECT id, name FROM force_elements').all();
    const ids = String(req.query.ids || '').split(',').map(Number).filter(Boolean);
    if (ids.length) fes = fes.filter((f) => ids.includes(f.id));
    fes.sort((a, b) => a.name.localeCompare(b.name, 'nl', { numeric: true }));
    const want = new Set(fes.map((f) => f.id));
    const per = new Map();
    const addQ = (aid, fe, q) => {
      if (!want.has(fe)) return;
      if (!per.has(aid)) per.set(aid, {});
      per.get(aid)[fe] = (per.get(aid)[fe] || 0) + q;
    };
    for (const x of db.prepare('SELECT article_id, fe_id, SUM(quantity) q FROM stock GROUP BY article_id, fe_id').all()) addQ(x.article_id, x.fe_id, x.q);
    for (const x of db.prepare("SELECT article_id, fe_id, COUNT(*) q FROM serial_items WHERE status = 'op_voorraad' GROUP BY article_id, fe_id").all()) addQ(x.article_id, x.fe_id, x.q);
    const norms = new Map();
    for (const n of db.prepare('SELECT article_id, fe_id, quantity FROM fe_norms WHERE quantity > 0').all()) {
      if (!norms.has(n.article_id)) norms.set(n.article_id, {});
      norms.get(n.article_id)[n.fe_id] = n.quantity;
    }
    const arts = db.prepare('SELECT id, code, article_number, name, unit, serial_tracked FROM articles').all();
    const rows = arts.filter((a) => per.has(a.id) || norms.has(a.id)).map((a) => {
      const q = {}; const norm = {};
      for (const f of fes) { q[f.id] = per.get(a.id)?.[f.id] || 0; norm[f.id] = norms.get(a.id)?.[f.id] ?? null; }
      const vals = Object.values(q);
      // Verschil: tegenover de norm als die er is, anders tegenover het hoogste aantal
      const short = fes.some((f) => (norm[f.id] != null ? q[f.id] !== norm[f.id] : q[f.id] !== Math.max(...vals)));
      return { ...a, q, norm, max: Math.max(...vals), min: Math.min(...vals), diff: short };
    }).filter((x) => fes.some((f) => x.q[f.id] || x.norm[f.id]))
      .sort((x, y) => x.article_number.localeCompare(y.article_number, 'nl', { numeric: true }));
    res.json({ fes, rows, differences: rows.filter((x) => x.diff).length });
  });

  r.get('/articles', lezer, (req, res) => {
    const where = [];
    const params = [];
    const q = str(req.query.q, 100);
    if (q) {
      where.push(`(a.article_number LIKE ? OR a.name LIKE ? OR a.code = ?
        OR EXISTS (SELECT 1 FROM force_elements f WHERE f.name LIKE ? AND (
          EXISTS (SELECT 1 FROM stock st WHERE st.article_id = a.id AND st.fe_id = f.id)
          OR EXISTS (SELECT 1 FROM serial_items s WHERE s.article_id = a.id AND s.fe_id = f.id AND s.status = 'op_voorraad')))
        OR EXISTS (SELECT 1 FROM serial_items s WHERE s.article_id = a.id AND s.serial_number LIKE ?))`);
      const like = `%${q.replace(/[%_]/g, (m) => '\\' + m)}%`;
      params.push(like, like, q.toUpperCase(), like, like);
    }
    const fe = req.query.fe !== undefined && req.query.fe !== '' ? Number(req.query.fe) : null;
    if (fe != null) {
      where.push(`(EXISTS (SELECT 1 FROM stock st WHERE st.article_id = a.id AND st.fe_id = ${fe | 0})
        OR EXISTS (SELECT 1 FROM serial_items s WHERE s.article_id = a.id AND s.fe_id = ${fe | 0} AND s.status = 'op_voorraad'))`);
    }
    const feTotal = fe != null ? `, (SELECT COALESCE(SUM(quantity),0) FROM stock st WHERE st.article_id = a.id AND st.fe_id = ${fe | 0})
      + (SELECT COUNT(*) FROM serial_items s WHERE s.article_id = a.id AND s.fe_id = ${fe | 0} AND s.status = 'op_voorraad') AS fe_total` : '';
    let sql = `SELECT a.*, ${inv.TOTAL_SQL} AS total${feTotal},
      (SELECT GROUP_CONCAT(name, ', ') FROM (SELECT DISTINCT f.name FROM force_elements f WHERE
        EXISTS (SELECT 1 FROM stock st WHERE st.article_id = a.id AND st.fe_id = f.id)
        OR EXISTS (SELECT 1 FROM serial_items s WHERE s.article_id = a.id AND s.fe_id = f.id AND s.status = 'op_voorraad') ORDER BY f.name)) AS fes,
      (SELECT COUNT(*) FROM stock st WHERE st.article_id = a.id) + (SELECT COUNT(DISTINCT location_id) FROM serial_items s WHERE s.article_id = a.id AND s.status = 'op_voorraad') AS location_count
      FROM articles a ${where.length ? 'WHERE ' + where.join(' AND ') : ''}`;
    sql = sql.replace(/LIKE \?/g, "LIKE ? ESCAPE '\\'");
    if (req.query.low === '1') {
      sql = `SELECT * FROM (${sql}) x WHERE (min_stock > 0 AND total < min_stock) OR EXISTS (SELECT 1 FROM fe_norms n WHERE n.article_id = x.id AND n.quantity > 0 AND n.quantity >
        (SELECT COALESCE(SUM(quantity),0) FROM stock st WHERE st.article_id = n.article_id AND st.fe_id = n.fe_id) + (SELECT COUNT(*) FROM serial_items s WHERE s.article_id = n.article_id AND s.fe_id = n.fe_id AND s.status = 'op_voorraad'))`;
    }
    const total = db.prepare(`SELECT COUNT(*) n FROM (${sql})`).get(...params).n;
    const limit = Math.min(500, Number(req.query.limit) || 100);
    const offset = Math.max(0, Number(req.query.offset) || 0);
    // Sorteren: nummer, naam, totaal, locaties of de voorraad van één force element (fe<id>)
    const feQty = (id) => `((SELECT COALESCE(SUM(quantity),0) FROM stock st WHERE st.article_id = x.id AND st.fe_id = ${id | 0})
      + (SELECT COUNT(*) FROM serial_items s WHERE s.article_id = x.id AND s.fe_id = ${id | 0} AND s.status = 'op_voorraad'))`;
    const sortKey = String(req.query.sort || 'number');
    const sortCol = { number: 'x.article_number COLLATE NOCASE', name: 'x.name COLLATE NOCASE', total: 'x.total', locs: 'x.location_count' }[sortKey]
      || (/^fe\d+$/.test(sortKey) ? feQty(Number(sortKey.slice(2))) : 'x.article_number COLLATE NOCASE');
    const dir = req.query.dir === 'desc' ? 'DESC' : 'ASC';
    const rows = db.prepare(`SELECT * FROM (${sql}) x ORDER BY ${sortCol} ${dir}, x.article_number COLLATE NOCASE LIMIT ? OFFSET ?`).all(...params, limit, offset);
    // Voorraad en norm per force element, voor de kolommen in de tabel
    if (rows.length) {
      const ids = rows.map((a) => a.id).join(',');
      const per = new Map(rows.map((a) => [a.id, {}]));
      const add = (aid, fe, k, n) => { const o = per.get(aid); (o[fe] ||= { qty: 0, norm: 0 })[k] += n; };
      for (const x of db.prepare(`SELECT article_id, fe_id, SUM(quantity) n FROM stock WHERE article_id IN (${ids}) GROUP BY article_id, fe_id`).all()) add(x.article_id, x.fe_id ?? 0, 'qty', x.n);
      for (const x of db.prepare(`SELECT article_id, fe_id, COUNT(*) n FROM serial_items WHERE status = 'op_voorraad' AND article_id IN (${ids}) GROUP BY article_id, fe_id`).all()) add(x.article_id, x.fe_id ?? 0, 'qty', x.n);
      for (const x of db.prepare(`SELECT article_id, fe_id, quantity n FROM fe_norms WHERE quantity > 0 AND article_id IN (${ids})`).all()) add(x.article_id, x.fe_id, 'norm', x.n);
      for (const a of rows) a.perFe = per.get(a.id);
    }
    res.json({ total, rows });
  });

  const feNames = () => new Map(db.prepare('SELECT id, name FROM force_elements').all().map((f) => [f.id, f.name]));

  function articleDetail(id) {
    const a = db.prepare(`SELECT a.*, ${inv.TOTAL_SQL} AS total FROM articles a WHERE a.id = ?`).get(id);
    if (!a) throw inv.notFound('Artikel niet gevonden');
    const paths = inv.locationPaths(db);
    const fen = feNames();
    const byFeLoc = (x, y) => (fen.get(x.fe_id) || '~').localeCompare(fen.get(y.fe_id) || '~', 'nl', { numeric: true })
      || x.location.localeCompare(y.location, 'nl', { numeric: true });
    a.stock = db.prepare('SELECT location_id, fe_id, quantity FROM stock WHERE article_id = ?').all(a.id)
      .map((s) => ({ ...s, location: paths.get(s.location_id), fe: fen.get(s.fe_id) || '' }))
      .sort(byFeLoc);
    a.serials = db.prepare('SELECT * FROM serial_items WHERE article_id = ? ORDER BY status, serial_number').all(a.id)
      .map((s) => ({ ...s, location: paths.get(s.location_id) || '', fe: fen.get(s.fe_id) || '' }));
    if (a.serial_tracked) {
      // Stuks op voorraad per locatie en force element
      const per = new Map();
      for (const s of a.serials) {
        if (s.status !== 'op_voorraad') continue;
        const k = `${s.location_id}|${s.fe_id}`;
        per.set(k, (per.get(k) || 0) + 1);
      }
      a.stock = [...per].map(([k, q]) => { const [lid, fe] = k.split('|').map(Number); return { location_id: lid, fe_id: fe, quantity: q, location: paths.get(lid), fe: fen.get(fe) || '' }; })
        .sort(byFeLoc);
    }
    // Totaal per force element
    const perFe = new Map();
    for (const s of a.stock) perFe.set(s.fe_id, (perFe.get(s.fe_id) || 0) + s.quantity);
    const normOf = new Map(db.prepare('SELECT fe_id, quantity FROM fe_norms WHERE article_id = ?').all(a.id).map((n) => [n.fe_id, n.quantity]));
    for (const f of normOf.keys()) if (!perFe.has(f)) perFe.set(f, 0);
    a.perFe = [...perFe].map(([fe_id, quantity]) => ({ fe_id, fe: fen.get(fe_id) || '', quantity, norm: normOf.get(fe_id) ?? null }))
      .sort((x, y) => (x.fe || '~').localeCompare(y.fe || '~', 'nl', { numeric: true }));
    a.norms = [...normOf].map(([fe_id, quantity]) => ({ fe_id, fe: fen.get(fe_id) || '', quantity }));
    a.outstanding = a.serial_tracked ? [] : inv.outstanding(db, a.id).map((o) => ({ ...o, fe: fen.get(o.fe_id) || '' }));
    return a;
  }

  r.get('/articles/:id', lezer, (req, res) => res.json(articleDetail(req.params.id)));

  function articleFields(body, existing = {}) {
    const f = {
      article_number: body.article_number != null ? str(body.article_number, 100) : existing.article_number,
      name: body.name != null ? str(body.name, 300) : existing.name,
      description: body.description != null ? str(body.description, 2000) : existing.description ?? '',
      unit: body.unit != null ? str(body.unit, 20) || 'st' : existing.unit ?? 'st',
      min_stock: body.min_stock != null ? inv.int(body.min_stock || 0, 'Minimumvoorraad') : existing.min_stock ?? 0,
      serial_tracked: body.serial_tracked != null ? (body.serial_tracked ? 1 : 0) : existing.serial_tracked ?? 0,
    };
    if (!f.article_number) throw inv.bad('Artikelnummer is verplicht');
    if (!f.name) throw inv.bad('Benaming is verplicht');
    return f;
  }

  /** norms: { feId: aantal } — 0 of leeg = geen norm. */
  function saveNorms(articleId, norms) {
    if (!norms || typeof norms !== 'object') return;
    for (const [k, v] of Object.entries(norms)) {
      const fe = inv.feIdOf(db, k);
      if (!fe) continue;
      const q = v === '' || v == null ? 0 : inv.int(v, 'Norm');
      if (q > 0) db.prepare('INSERT INTO fe_norms (article_id, fe_id, quantity) VALUES (?, ?, ?) ON CONFLICT (article_id, fe_id) DO UPDATE SET quantity = excluded.quantity').run(articleId, fe, q);
      else db.prepare('DELETE FROM fe_norms WHERE article_id = ? AND fe_id = ?').run(articleId, fe);
    }
  }

  r.post('/articles', beheerder, (req, res) => {
    const f = articleFields(req.body);
    if (db.prepare('SELECT 1 FROM articles WHERE article_number = ?').get(f.article_number)) throw inv.bad('Artikelnummer bestaat al');
    const id = db.tx(() => {
      const nid = Number(db.prepare(`INSERT INTO articles (article_number, name, description, unit, min_stock, serial_tracked)
        VALUES (?, ?, ?, ?, ?, ?)`).run(f.article_number, f.name, f.description, f.unit, f.min_stock, f.serial_tracked).lastInsertRowid);
      db.assignCode('articles', nid);
      saveNorms(nid, req.body.norms);
      return nid;
    });
    res.json({ id });
  });

  r.put('/articles/:id', beheerder, (req, res) => {
    const a = inv.getArticle(db, req.params.id);
    const f = articleFields(req.body, a);
    const dup = db.prepare('SELECT id FROM articles WHERE article_number = ? AND id != ?').get(f.article_number, a.id);
    if (dup) throw inv.bad('Artikelnummer bestaat al');
    if (f.serial_tracked !== a.serial_tracked) {
      const has = f.serial_tracked
        ? db.prepare('SELECT COALESCE(SUM(quantity),0) n FROM stock WHERE article_id = ?').get(a.id).n
        : db.prepare('SELECT COUNT(*) n FROM serial_items WHERE article_id = ?').get(a.id).n;
      if (has) throw inv.bad(f.serial_tracked
        ? 'Er ligt nog bulkvoorraad van dit artikel; geef die eerst uit of tel naar 0 voordat je serienummers aanzet'
        : 'Dit artikel heeft al serienummers; je kunt het niet terugzetten naar bulk');
    }
    db.tx(() => {
      db.prepare(`UPDATE articles SET article_number = ?, name = ?, description = ?, unit = ?, min_stock = ?, serial_tracked = ? WHERE id = ?`)
        .run(f.article_number, f.name, f.description, f.unit, f.min_stock, f.serial_tracked, a.id);
      saveNorms(a.id, req.body.norms);
    });
    res.json({ ok: true });
  });

  r.delete('/articles/:id', admin, (req, res) => {
    const a = articleDetail(req.params.id);
    if (a.total > 0 || a.serials.some((s) => s.status === 'uitgegeven')) throw inv.bad('Dit artikel heeft nog voorraad of uitgegeven stuks');
    db.prepare('DELETE FROM articles WHERE id = ?').run(a.id);
    res.json({ ok: true });
  });

  // ------------------------------------------------------------ serienummers
  r.get('/serials/:id', lezer, (req, res) => {
    const s = inv.getSerial(db, req.params.id);
    const paths = inv.locationPaths(db);
    s.location = paths.get(s.location_id) || '';
    s.fe = inv.feName(db, s.fe_id);
    s.article = db.prepare('SELECT id, code, article_number, name FROM articles WHERE id = ?').get(s.article_id);
    res.json(s);
  });

  r.put('/serials/:id', beheerder, (req, res) => {
    const s = inv.getSerial(db, req.params.id);
    const sn = req.body.serial_number != null ? str(req.body.serial_number, 100) : s.serial_number;
    if (!sn) throw inv.bad('Serienummer is leeg');
    if (db.prepare('SELECT 1 FROM serial_items WHERE article_id = ? AND serial_number = ? AND id != ?').get(s.article_id, sn, s.id)) {
      throw inv.bad('Dit serienummer bestaat al bij dit artikel');
    }
    db.prepare('UPDATE serial_items SET serial_number = ?, notes = ? WHERE id = ?')
      .run(sn, req.body.notes != null ? str(req.body.notes, 1000) : s.notes, s.id);
    res.json({ ok: true });
  });

  r.post('/serials/:id/writeoff', beheerder, (req, res) => {
    res.json(inv.writeOffSerial(db, { serialItemId: Number(req.params.id), note: str(req.body.note), userId: req.user.id, allowed: req.allowedFes }));
  });

  // ------------------------------------------------------------ locaties
  r.get('/locations', lezer, (_req, res) => {
    const paths = inv.locationPaths(db);
    const rows = db.prepare(`SELECT l.*,
      (SELECT COUNT(*) FROM stock st WHERE st.location_id = l.id) AS bulk_lines,
      (SELECT COALESCE(SUM(quantity),0) FROM stock st WHERE st.location_id = l.id) AS bulk_units,
      (SELECT COUNT(*) FROM serial_items s WHERE s.location_id = l.id AND s.status = 'op_voorraad') AS serial_count,
      (SELECT COUNT(*) FROM locations c WHERE c.parent_id = l.id) AS child_count,
      (SELECT GROUP_CONCAT(fe_id) FROM (SELECT fe_id FROM stock WHERE location_id = l.id AND quantity > 0
         UNION SELECT fe_id FROM serial_items WHERE location_id = l.id AND status = 'op_voorraad')) AS fe_list
      FROM locations l`).all().map(({ fe_list: fl, ...l }) => ({ ...l, path: paths.get(l.id), fes: fl ? String(fl).split(',').map(Number) : [] }));
    rows.sort((a, b) => a.path.localeCompare(b.path, 'nl', { numeric: true }));
    res.json({ types: LOCATION_TYPES, rows });
  });

  function locationDetail(id, recursive) {
    const l = inv.getLocation(db, id);
    const paths = inv.locationPaths(db);
    l.path = paths.get(l.id);
    l.children = db.prepare('SELECT id, code, name, type FROM locations WHERE parent_id = ?').all(l.id)
      .sort((a, b) => a.name.localeCompare(b.name, 'nl', { numeric: true }));
    const ids = recursive ? inv.descendantIds(db, l.id) : [l.id];
    const ph = ids.map(() => '?').join(',');
    const fen = feNames();
    l.bulk = db.prepare(`SELECT st.location_id, st.fe_id, st.quantity, a.id AS article_id, a.article_number, a.name, a.unit
      FROM stock st JOIN articles a ON a.id = st.article_id WHERE st.location_id IN (${ph}) ORDER BY a.article_number`).all(...ids)
      .map((x) => ({ ...x, location: paths.get(x.location_id), fe: fen.get(x.fe_id) || '' }));
    l.serials = db.prepare(`SELECT s.id, s.code, s.serial_number, s.location_id, s.fe_id, a.id AS article_id, a.article_number, a.name
      FROM serial_items s JOIN articles a ON a.id = s.article_id
      WHERE s.location_id IN (${ph}) AND s.status = 'op_voorraad' ORDER BY a.article_number, s.serial_number`).all(...ids)
      .map((x) => ({ ...x, location: paths.get(x.location_id), fe: fen.get(x.fe_id) || '' }));
    // Samenvatting per force element
    const per = new Map();
    for (const x of l.bulk) per.set(x.fe_id, (per.get(x.fe_id) || 0) + x.quantity);
    for (const x of l.serials) per.set(x.fe_id, (per.get(x.fe_id) || 0) + 1);
    l.perFe = [...per].map(([fe_id, quantity]) => ({ fe_id, fe: fen.get(fe_id) || '', quantity }))
      .sort((x, y) => (x.fe || '~').localeCompare(y.fe || '~', 'nl', { numeric: true }));
    return l;
  }

  r.get('/locations/:id', lezer, (req, res) => res.json(locationDetail(req.params.id, req.query.recursive === '1')));

  function checkParent(parentId, selfId) {
    if (parentId == null) return;
    inv.getLocation(db, parentId);
    if (selfId != null && inv.descendantIds(db, selfId).includes(Number(parentId))) {
      throw inv.bad('Een locatie kan niet onder zichzelf of een eigen sublocatie hangen');
    }
  }

  // Locaties beheren: beheerder/admin, of de beheerder van een force element.
  // Die laatste niet waar materiaal van een ander force element ligt.
  const isBoss = (req) => req.user.role === 'admin' || req.user.role === 'beheerder';
  const locEditor = (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Niet ingelogd' });
    if (isBoss(req) || req.user.managedFes?.length) return next();
    return res.status(403).json({ error: 'Onvoldoende rechten' });
  };
  const checkLocOpen = (req, locId) => {
    if (isBoss(req) || locId == null) return;
    const ids = inv.descendantIds(db, Number(locId));
    const ph = ids.map(() => '?').join(',');
    const own = req.user.managedFes;
    const other = db.prepare(`SELECT DISTINCT fe_id FROM (
        SELECT fe_id FROM stock WHERE location_id IN (${ph}) AND quantity > 0
        UNION SELECT fe_id FROM serial_items WHERE location_id IN (${ph}) AND status = 'op_voorraad')`).all(...ids, ...ids)
      .map((r) => r.fe_id).filter((f) => !own.includes(f));
    if (other.length) {
      const names = other.map((f) => (f ? inv.feName(db, f) : 'zonder force element'));
      throw new inv.HttpError(403, `Hier ligt materiaal van ${names.join(', ')}. Dat mag alleen de magazijnbeheerder wijzigen.`);
    }
  };

  r.post('/locations', locEditor, (req, res) => {
    const name = str(req.body.name, 120);
    if (!name) throw inv.bad('Naam is verplicht');
    const type = LOCATION_TYPES.includes(req.body.type) ? req.body.type : 'overig';
    const parent = idOrNull(req.body.parent_id);
    checkParent(parent);
    checkLocOpen(req, parent);
    if (db.prepare('SELECT 1 FROM locations WHERE name = ? COLLATE NOCASE AND parent_id IS ?').get(name, parent)) {
      throw inv.bad('Er bestaat hier al een locatie met die naam');
    }
    const id = db.tx(() => {
      const nid = Number(db.prepare('INSERT INTO locations (name, type, parent_id, notes) VALUES (?, ?, ?, ?)')
        .run(name, type, parent, str(req.body.notes, 1000)).lastInsertRowid);
      db.assignCode('locations', nid);
      return nid;
    });
    res.json({ id });
  });

  // Meerdere sublocaties tegelijk, bijv. "Plank 1" t/m "Plank 6".
  r.post('/locations/bulk', locEditor, (req, res) => {
    const prefix = str(req.body.prefix, 100);
    const from = inv.int(req.body.from, 'Van', { min: 0 });
    const to = inv.int(req.body.to, 'Tot', { min: 0 });
    if (!prefix) throw inv.bad('Naam is verplicht');
    if (to < from || to - from > 199) throw inv.bad('Kies een reeks van maximaal 200');
    const type = LOCATION_TYPES.includes(req.body.type) ? req.body.type : 'overig';
    const parent = idOrNull(req.body.parent_id);
    checkParent(parent);
    checkLocOpen(req, parent);
    const ids = db.tx(() => {
      const out = [];
      for (let i = from; i <= to; i++) {
        const name = `${prefix} ${i}`;
        if (db.prepare('SELECT 1 FROM locations WHERE name = ? COLLATE NOCASE AND parent_id IS ?').get(name, parent)) continue;
        const nid = Number(db.prepare('INSERT INTO locations (name, type, parent_id) VALUES (?, ?, ?)').run(name, type, parent).lastInsertRowid);
        db.assignCode('locations', nid);
        out.push(nid);
      }
      return out;
    });
    res.json({ ids });
  });

  r.put('/locations/:id', locEditor, (req, res) => {
    const l = inv.getLocation(db, req.params.id);
    checkLocOpen(req, l.id);
    const name = req.body.name != null ? str(req.body.name, 120) : l.name;
    if (!name) throw inv.bad('Naam is verplicht');
    const type = req.body.type != null ? (LOCATION_TYPES.includes(req.body.type) ? req.body.type : 'overig') : l.type;
    const parent = req.body.parent_id !== undefined ? idOrNull(req.body.parent_id) : l.parent_id;
    checkParent(parent, l.id);
    if (parent !== l.parent_id) checkLocOpen(req, parent);
    if (db.prepare('SELECT 1 FROM locations WHERE name = ? COLLATE NOCASE AND parent_id IS ? AND id != ?').get(name, parent, l.id)) {
      throw inv.bad('Er bestaat hier al een locatie met die naam');
    }
    db.prepare('UPDATE locations SET name = ?, type = ?, parent_id = ?, notes = ? WHERE id = ?')
      .run(name, type, parent, req.body.notes != null ? str(req.body.notes, 1000) : l.notes, l.id);
    res.json({ ok: true });
  });

  r.delete('/locations/:id', locEditor, (req, res) => {
    const l = locationDetail(req.params.id, false);
    checkLocOpen(req, l.id);
    if (l.children.length) throw inv.bad('Deze locatie heeft nog sublocaties');
    if (l.bulk.length || l.serials.length) throw inv.bad('Op deze locatie ligt nog voorraad');
    db.tx(() => {
      db.prepare('UPDATE serial_items SET location_id = NULL WHERE location_id = ?').run(l.id);
      db.prepare('DELETE FROM locations WHERE id = ?').run(l.id);
    });
    res.json({ ok: true });
  });

  // ------------------------------------------------------------ scannen
  r.get('/scan/:code', lezer, (req, res) => {
    const hit = inv.resolveCode(db, req.params.code);
    if (hit.type === 'article') return res.json({ type: 'article', article: articleDetail(hit.id) });
    if (hit.type === 'location') return res.json({ type: 'location', location: locationDetail(hit.id, true) });
    if (hit.type === 'recipient') return res.json({ type: 'recipient', recipient: recipientDetail(hit.id) });
    if (hit.type === 'serial') {
      const s = inv.getSerial(db, hit.id);
      return res.json({ type: 'serial', serialId: s.id, article: articleDetail(s.article_id) });
    }
    // Zelfde serienummer bij meerdere artikelen
    const paths = inv.locationPaths(db);
    const list = hit.ids.map((id) => {
      const s = inv.getSerial(db, id);
      const a = db.prepare('SELECT article_number, name FROM articles WHERE id = ?').get(s.article_id);
      return { ...s, ...a, location: paths.get(s.location_id) || '' };
    });
    res.json({ type: 'serial_multiple', serials: list });
  });

  // ------------------------------------------------------------ mutaties
  const body = (req) => ({
    articleId: idOrNull(req.body.articleId),
    serialItemId: idOrNull(req.body.serialItemId),
    locationId: idOrNull(req.body.locationId),
    fromLocationId: idOrNull(req.body.fromLocationId),
    toLocationId: idOrNull(req.body.toLocationId),
    feId: req.body.feId,
    toFeId: req.body.toFeId,
    quantity: req.body.quantity,
    countedQuantity: req.body.countedQuantity,
    serials: Array.isArray(req.body.serials) ? req.body.serials : excel.splitSerials(req.body.serials),
    issuedTo: str(req.body.issuedTo, 120),
    note: str(req.body.note, 500),
    userId: req.user.id,
    allowed: req.allowedFes,
    mayReceive: req.mayReceive,
  });
  r.post('/actions/receive', gebruiker, (req, res) => res.json(inv.receive(db, body(req))));
  r.post('/actions/move', gebruiker, (req, res) => res.json(inv.move(db, body(req))));
  r.post('/actions/issue', gebruiker, (req, res) => res.json(inv.issue(db, body(req))));
  r.post('/actions/return', gebruiker, (req, res) => res.json(inv.giveBack(db, body(req))));
  r.post('/actions/reject', gebruiker, (req, res) => res.json(inv.reject(db, body(req))));
  // Direct tellen (voorraad meteen aanpassen): magazijnbeheerder, of de beheerder van dat force element. Anderen gebruiken Tellingen.
  r.post('/actions/count', gebruiker, (req, res) => {
    const fe = inv.feIdOf(db, req.body.feId);
    if (!isBoss(req) && !(req.user.managedFes || []).includes(fe)) {
      throw new inv.HttpError(403, 'Direct tellen mag alleen de magazijnbeheerder of de beheerder van dit force element. Gebruik Tellingen: daar keurt de beheerder de verschillen goed.');
    }
    res.json(inv.count(db, body(req)));
  });

  // ------------------------------------------------------------ historie
  function movementsQuery({ article, location, type, user, fe, issued, limit = 100, offset = 0 }) {
    const where = [];
    const params = [];
    if (article) { where.push('m.article_id = ?'); params.push(Number(article)); }
    if (location) {
      const ids = inv.descendantIds(db, Number(location));
      const ph = ids.map(() => '?').join(',');
      where.push(`(m.from_location_id IN (${ph}) OR m.to_location_id IN (${ph}))`);
      params.push(...ids, ...ids);
    }
    if (type) { where.push('m.type = ?'); params.push(String(type)); }
    if (user) { where.push('m.user_id = ?'); params.push(Number(user)); }
    if (issued) { where.push('m.issued_to = ? COLLATE NOCASE'); params.push(String(issued)); }
    if (fe !== undefined && fe !== '') { where.push('(m.fe_id = ? OR m.to_fe_id = ?)'); params.push(Number(fe), Number(fe)); }
    return db.prepare(`SELECT m.*, a.article_number, a.name AS article_name, s.serial_number, u.username,
        COALESCE(f1.name, '') AS fe, f2.name AS to_fe
      FROM movements m LEFT JOIN articles a ON a.id = m.article_id LEFT JOIN serial_items s ON s.id = m.serial_item_id
      LEFT JOIN force_elements f1 ON f1.id = m.fe_id LEFT JOIN force_elements f2 ON f2.id = m.to_fe_id
      LEFT JOIN users u ON u.id = m.user_id ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY m.id DESC LIMIT ? OFFSET ?`).all(...params, Math.min(500, Number(limit) || 100), Math.max(0, Number(offset) || 0));
  }
  const withPaths = (m, paths) => ({ ...m, from: paths.get(m.from_location_id) || '', to: paths.get(m.to_location_id) || '' });

  r.get('/movements', lezer, (req, res) => {
    const paths = inv.locationPaths(db);
    res.json(movementsQuery(req.query).map((m) => withPaths(m, paths)));
  });

  // ------------------------------------------------------------ Excel
  const rawXlsx = express.raw({ type: () => true, limit: '20mb' });
  r.post('/import', beheerder, rawXlsx, wrap(async (req, res) => {
    if (!req.body?.length) throw inv.bad('Geen bestand ontvangen');
    const parsed = await excel.parseWorkbook(req.body);
    const result = excel.applyImport(db, parsed.rows, {
      dryRun: req.query.commit !== '1',
      userId: req.user.id,
      defaultLocationId: req.query.location ? Number(req.query.location) : null,
    });
    res.json({ sheet: parsed.sheet, columns: parsed.columns, ...result });
  }));

  const sendXlsx = (res, buf, name) => {
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    res.send(Buffer.from(buf));
  };
  r.get('/import/template', lezer, wrap(async (_req, res) => sendXlsx(res, await excel.templateWorkbook(), 'import-voorbeeld.xlsx')));
  r.get('/export', lezer, wrap(async (req, res) => {
    const buf = await excel.exportWorkbook(db, { includeHistory: req.query.history !== '0' });
    sendXlsx(res, buf, `voorraad-${new Date().toISOString().slice(0, 10)}.xlsx`);
  }));

  // ------------------------------------------------------------ tellingen (telrondes)
  r.get('/stocktakes', lezer, (_req, res) => res.json({ rows: stocktake.list(db) }));
  r.post('/stocktakes', gebruiker, (req, res) => {
    let feId = req.body.feId;
    // Wie maar in bepaalde force elements mag werken, telt alleen een eigen force element
    if ((feId === undefined || feId === null || feId === '') && req.allowedFes) {
      if (req.allowedFes.size !== 1) throw inv.bad('Kies welk force element je telt');
      [feId] = req.allowedFes;
    }
    res.json(stocktake.create(db, { name: str(req.body.name, 100), locationId: idOrNull(req.body.locationId), feId, userId: req.user.id, allowed: req.allowedFes }));
  });
  r.get('/stocktakes/:id', lezer, (req, res) => res.json(stocktake.report(db, req.params.id)));
  r.post('/stocktakes/:id/count', gebruiker, (req, res) => res.json(stocktake.count(db, {
    id: req.params.id, locationId: idOrNull(req.body.locationId), articleId: idOrNull(req.body.articleId), serialItemId: idOrNull(req.body.serialItemId),
    feId: req.body.feId, add: req.body.add, set: req.body.set, remove: !!req.body.remove, done: req.body.done, userId: req.user.id, allowed: req.allowedFes })));
  r.post('/stocktakes/:id/close', gebruiker, (req, res) => res.json(stocktake.setStatus(db, req.params.id, 'afgesloten')));
  r.post('/stocktakes/:id/reopen', gebruiker, (req, res) => res.json(stocktake.setStatus(db, req.params.id, 'open')));
  r.post('/stocktakes/:id/apply', beheerder, (req, res) => res.json(stocktake.apply(db, req.params.id, { userId: req.user.id })));
  r.delete('/stocktakes/:id', gebruiker, (req, res) => {
    const st = stocktake.get(db, req.params.id);
    if (!isBoss(req) && st.created_by !== req.user.id) throw new inv.HttpError(403, 'Alleen wie de telling startte of de magazijnbeheerder mag hem verwijderen');
    res.json(stocktake.remove(db, st.id));
  });
  r.get('/stocktakes/:id/export', lezer, wrap(async (req, res) => {
    const st = stocktake.get(db, req.params.id);
    const safe = st.name.replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-') || 'telling';
    sendXlsx(res, await stocktake.workbook(db, st.id), `${safe}-${new Date().toISOString().slice(0, 10)}.xlsx`);
  }));

  // Volledige back-up van de database downloaden (admin)
  r.get('/backup', admin, (_req, res) => {
    const os = require('node:os');
    const fs = require('node:fs');
    const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wms-')), 'backup.db');
    db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
    res.download(tmp, `warehouse-backup-${new Date().toISOString().slice(0, 10)}.db`, () => {
      fs.rm(path.dirname(tmp), { recursive: true, force: true }, () => {});
    });
  });

  // Losse QR-code als SVG, om op het scherm te tonen
  r.get('/qr/:code', lezer, wrap(async (req, res) => {
    const code = str(req.params.code, 100);
    if (!code) throw inv.bad('Lege code');
    const svg = await QRCode.toString(code, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
    res.setHeader('Content-Type', 'image/svg+xml');
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.send(svg);
  }));

  // ------------------------------------------------------------ labels
  r.get('/labels/formats', lezer, (_req, res) => {
    res.json(Object.entries(labels.SHEETS).map(([id, s]) => ({ id, name: s.name })).concat([{ id: 'roll', name: 'Labelprinter: 1 label per pagina (eigen maat)' }]));
  });

  r.get('/labels', lezer, wrap(async (req, res) => {
    const type = req.query.type;
    const idList = String(req.query.ids || '').split(',').map(Number).filter(Boolean);
    const paths = inv.locationPaths(db);
    let items = [];
    const ph = () => idList.map(() => '?').join(',');
    if (type === 'articles') {
      let rows;
      if (req.query.all === '1') {
        rows = req.query.fe !== undefined && req.query.fe !== ''
          ? db.prepare(`SELECT * FROM articles a WHERE EXISTS (SELECT 1 FROM stock st WHERE st.article_id = a.id AND st.fe_id = ?)
              OR EXISTS (SELECT 1 FROM serial_items s WHERE s.article_id = a.id AND s.fe_id = ? AND s.status = 'op_voorraad') ORDER BY article_number`).all(Number(req.query.fe), Number(req.query.fe))
          : db.prepare('SELECT * FROM articles ORDER BY article_number').all();
      } else {
        rows = idList.length ? db.prepare(`SELECT * FROM articles WHERE id IN (${ph()}) ORDER BY article_number`).all(...idList) : [];
      }
      items = rows.map((a) => ({ code: a.code, title: a.article_number, subtitle: a.name, extra: a.unit && a.unit !== 'st' ? a.unit : '' }));
    } else if (type === 'locations') {
      let ids = idList;
      if (req.query.tree) ids = inv.descendantIds(db, Number(req.query.tree));
      if (req.query.all === '1') ids = db.prepare('SELECT id FROM locations').all().map((r) => r.id);
      const rows = ids.length ? db.prepare(`SELECT * FROM locations WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids) : [];
      rows.sort((a, b) => paths.get(a.id).localeCompare(paths.get(b.id), 'nl', { numeric: true }));
      items = rows.map((l) => {
        const p = paths.get(l.id);
        const parent = p.includes(' › ') ? p.slice(0, p.lastIndexOf(' › ')) : '';
        return { code: l.code, title: l.name, subtitle: parent, extra: l.type };
      });
    } else if (type === 'serials') {
      let rows;
      if (req.query.article) {
        rows = db.prepare("SELECT s.*, a.article_number, a.name FROM serial_items s JOIN articles a ON a.id = s.article_id WHERE s.article_id = ? AND s.status != 'afgeschreven' ORDER BY s.serial_number").all(Number(req.query.article));
      } else if (req.query.all === '1') {
        // Alle serienummers (eventueel van één force element), niet de afgeschreven.
        rows = req.query.fe !== undefined && req.query.fe !== ''
          ? db.prepare("SELECT s.*, a.article_number, a.name FROM serial_items s JOIN articles a ON a.id = s.article_id WHERE s.status != 'afgeschreven' AND s.fe_id = ? ORDER BY a.article_number, s.serial_number").all(Number(req.query.fe))
          : db.prepare("SELECT s.*, a.article_number, a.name FROM serial_items s JOIN articles a ON a.id = s.article_id WHERE s.status != 'afgeschreven' ORDER BY a.article_number, s.serial_number").all();
      } else {
        rows = idList.length ? db.prepare(`SELECT s.*, a.article_number, a.name FROM serial_items s JOIN articles a ON a.id = s.article_id WHERE s.id IN (${ph()}) ORDER BY a.article_number, s.serial_number`).all(...idList) : [];
      }
      const fen = feNames();
      items = rows.map((s) => ({ code: s.code, title: `SN ${s.serial_number}`, subtitle: s.name, extra: [s.article_number, fen.get(s.fe_id)].filter(Boolean).join(' · ') }));
    } else if (type === 'recipients') {
      const rows = req.query.all === '1'
        ? db.prepare('SELECT * FROM recipients WHERE active = 1').all()
        : (idList.length ? db.prepare(`SELECT * FROM recipients WHERE id IN (${ph()})`).all(...idList) : []);
      rows.sort((a, b) => a.name.localeCompare(b.name, 'nl', { numeric: true }));
      items = rows.map((p) => ({ code: p.code, title: p.name, subtitle: p.kind === 'persoon' ? '' : p.kind, extra: 'ontvanger' }));
    } else {
      throw inv.bad('Onbekend labeltype');
    }
    if (!items.length) throw inv.bad('Geen labels geselecteerd');
    if (items.length > 5000) throw inv.bad('Maximaal 5000 labels per keer');
    const pdf = await labels.buildPdf(items, {
      format: req.query.format, width: req.query.width, height: req.query.height,
      skip: req.query.skip, copies: req.query.copies, border: req.query.border === '1',
    });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="labels-${type}.pdf"`);
    res.send(pdf);
  }));

  app.use('/api', r);
  app.use('/api', (_req, res) => res.status(404).json({ error: 'Niet gevonden' }));

  // ------------------------------------------------------------ frontend
  app.use('/vendor/html5-qrcode.min.js', (_req, res) =>
    res.sendFile(require.resolve('html5-qrcode/html5-qrcode.min.js')));
  app.use(express.static(path.join(__dirname, '..', 'public'), { index: 'index.html', maxAge: '1h' }));
  app.get('*', (_req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'index.html')));

  // Foutafhandeling
  app.use((err, _req, res, _next) => {
    const status = err.status || (err.type === 'entity.too.large' ? 413 : 500);
    if (status >= 500) console.error(err);
    res.status(status).json({ error: status >= 500 ? 'Er ging iets mis op de server' : err.message });
  });

  return app;
}

module.exports = { createApp, LOCATION_TYPES };
