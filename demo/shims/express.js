'use strict';
// Minimale Express-vervanger zodat src/app.js in de browser draait (alleen wat de app gebruikt).
const { Buffer } = require('buffer');

function compile(path, end) {
  if (path === '*') return { re: /^.*$/, keys: [] };
  const keys = [];
  const src = path.replace(/\/$/, '').replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; });
  return { re: new RegExp('^' + src + (end ? '/?$' : '(?=/|$)')), keys };
}

class Router {
  constructor() { this.stack = []; }
  use(...args) {
    let path = '';
    if (typeof args[0] === 'string') path = args.shift();
    if (path === '/') path = '';
    for (const fn of args.flat()) this.stack.push({ method: null, ...compile(path, false), fn });
    return this;
  }
  _route(method, path, fns) { for (const fn of fns.flat()) this.stack.push({ method, ...compile(path, true), fn }); return this; }
  get(p, ...f) { return this._route('GET', p, f); }
  post(p, ...f) { return this._route('POST', p, f); }
  put(p, ...f) { return this._route('PUT', p, f); }
  delete(p, ...f) { return this._route('DELETE', p, f); }
  disable() {}
  set() {}
  handle(req, res, done) {
    let i = 0;
    const next = (err) => {
      if (res.finished) return;
      const layer = this.stack[i++];
      if (!layer) return done(err);
      const m = layer.re.exec(req.path);
      if (!m || (layer.method && layer.method !== req.method)) return next(err);
      const isErr = typeof layer.fn === 'function' && layer.fn.length === 4;
      if (err && !isErr) return next(err);
      if (!err && isErr) return next();
      const params = { ...req.params };
      layer.keys.forEach((k, j) => { params[k] = decodeURIComponent(m[j + 1]); });
      req.params = params;
      const origPath = req.path;
      if (!layer.method && m[0]) req.path = origPath.slice(m[0].length) || '/';
      let called = false;
      const nx = (e) => { if (called) return; called = true; req.path = origPath; next(e); };
      try {
        const r = isErr ? layer.fn(err, req, res, nx) : layer.fn.handle ? layer.fn.handle(req, res, nx) : layer.fn(req, res, nx);
        if (r && typeof r.catch === 'function') r.catch(nx);
      } catch (e) {
        nx(e);
      }
    };
    next();
  }
}

function express() {
  return new Router();
}
express.Router = () => new Router();
express.json = () => (_req, _res, next) => next();
express.static = () => (_req, _res, next) => next();
express.raw = () => (req, _res, next) => {
  if (req.body && !Buffer.isBuffer(req.body)) req.body = Buffer.from(req.body);
  next();
};

/** Voer een verzoek uit tegen de app en geef { status, headers, body } terug. */
express.dispatch = (app, { method, path, query, headers, body }) => new Promise((resolve) => {
  const resHeaders = {};
  const res = {
    statusCode: 200,
    finished: false,
    status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { resHeaders[k.toLowerCase()] = v; },
    getHeader(k) { return resHeaders[k.toLowerCase()]; },
    json(o) { this.setHeader('content-type', 'application/json'); this.send(JSON.stringify(o)); },
    send(b) {
      if (this.finished) return;
      this.finished = true;
      resolve({ status: this.statusCode, headers: resHeaders, body: b });
    },
    sendFile() { this.status(404).json({ error: 'Niet beschikbaar in de demo' }); },
    download() { this.status(404).json({ error: 'Niet beschikbaar in de demo' }); },
  };
  const req = { method, url: path, path, query, headers, body, params: {}, ip: 'demo', secure: true };
  app.handle(req, res, (err) => {
    if (err) { console.error(err); res.status(500).json({ error: String(err.message || err) }); }
    else res.status(404).json({ error: 'Niet gevonden' });
  });
});

module.exports = express;
