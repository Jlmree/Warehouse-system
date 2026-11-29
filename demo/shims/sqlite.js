'use strict';
// node:sqlite (DatabaseSync) nagebouwd op sql.js, zodat src/db.js ongewijzigd in de browser werkt.
let SQL = null;
let initialBytes = null;
const listeners = [];

function setup(sqlJs, bytes) { SQL = sqlJs; initialBytes = bytes || null; }
function onWrite(fn) { listeners.push(fn); }

const norm = (params) => params.map((p) => (p === undefined ? null : typeof p === 'boolean' ? (p ? 1 : 0) : p));

class StatementSync {
  constructor(db, sql) { this.db = db; this.sql = sql; }
  get(...p) {
    const st = this.db._db.prepare(this.sql);
    try { st.bind(norm(p)); return st.step() ? st.getAsObject() : undefined; } finally { st.free(); }
  }
  all(...p) {
    const st = this.db._db.prepare(this.sql);
    const out = [];
    try { st.bind(norm(p)); while (st.step()) out.push(st.getAsObject()); } finally { st.free(); }
    return out;
  }
  run(...p) {
    this.db._db.run(this.sql, norm(p));
    const changes = this.db._db.getRowsModified();
    const lastInsertRowid = this.db._db.exec('SELECT last_insert_rowid()')[0].values[0][0];
    this.db._changed();
    return { changes, lastInsertRowid };
  }
}

class DatabaseSync {
  constructor() {
    if (!SQL) throw new Error('sql.js is niet geladen');
    this._db = new SQL.Database(initialBytes || undefined);
  }
  _changed() { listeners.forEach((fn) => fn(this)); }
  exec(sql) { this._db.exec(sql); this._changed(); }
  prepare(sql) { return new StatementSync(this, sql); }
  export() { return this._db.export(); }
  close() { this._db.close(); }
}

module.exports = { DatabaseSync, setup, onWrite };
