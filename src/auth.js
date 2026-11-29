'use strict';
const crypto = require('node:crypto');

const SESSION_DAYS = 30;
const COOKIE = 'wms_session';

// Rollen van hoog naar laag. Een rol mag alles wat de lagere rollen mogen.
const ROLES = ['lezer', 'gebruiker', 'beheerder', 'admin'];

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

function verifyPassword(password, stored) {
  const [alg, saltHex, hashHex] = String(stored).split('$');
  if (alg !== 'scrypt' || !saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, 'hex');
  const actual = crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), expected.length);
  return crypto.timingSafeEqual(expected, actual);
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function createSession(db, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + SESSION_DAYS * 864e5).toISOString();
  db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)').run(token, userId, expires);
  db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(new Date().toISOString());
  return token;
}

function sessionCookie(token, req) {
  const secure = req.secure ? '; Secure' : '';
  return `${COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_DAYS * 86400}${secure}`;
}

function clearCookie() {
  return `${COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;
}

/** Middleware: zet req.user als er een geldige sessie is. */
function loadUser(db) {
  const q = db.prepare(`
    SELECT u.id, u.username, u.display_name, u.role FROM sessions s
    JOIN users u ON u.id = s.user_id
    WHERE s.token = ? AND s.expires_at > ? AND u.active = 1`);
  const feQ = db.prepare('SELECT fe_id FROM user_force_elements WHERE user_id = ?');
  const mgrQ = db.prepare('SELECT id FROM force_elements WHERE manager_id = ?');
  return (req, _res, next) => {
    const token = parseCookies(req.headers.cookie)[COOKIE];
    req.sessionToken = token;
    req.user = token ? q.get(token, new Date().toISOString()) || null : null;
    if (req.user) {
      // Force elements waarin deze gebruiker mag werken; null = alle (admin altijd alle).
      // Beheerder van een force element mag daar altijd in werken.
      const managed = mgrQ.all(req.user.id).map((r) => r.id);
      const ids = req.user.role === 'admin' ? [] : feQ.all(req.user.id).map((r) => r.fe_id);
      req.user.fes = ids.length ? [...new Set([...ids, ...managed])] : null;
      req.user.managedFes = managed;
      req.allowedFes = req.user.fes ? new Set(req.user.fes) : null;
      // Wie mag materiaal ontvangen dat onderweg is naar force element fe
      const boss = req.user.role === 'admin' || req.user.role === 'beheerder';
      const mgrOf = db.prepare('SELECT manager_id FROM force_elements WHERE id = ?');
      req.mayReceive = (fe) => boss || managed.includes(fe) || !mgrOf.get(fe)?.manager_id;
    }
    next();
  };
}

/** Middleware: vereist minimaal de opgegeven rol. */
function requireRole(minRole) {
  const min = ROLES.indexOf(minRole);
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Niet ingelogd' });
    if (ROLES.indexOf(req.user.role) < min) return res.status(403).json({ error: 'Onvoldoende rechten' });
    next();
  };
}

module.exports = {
  ROLES, COOKIE, hashPassword, verifyPassword, createSession, sessionCookie, clearCookie, loadUser, requireRole,
};
