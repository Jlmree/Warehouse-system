'use strict';
exports.join = (...parts) => parts.filter((p) => typeof p === 'string' && p).join('/');
exports.dirname = (p) => String(p).split('/').slice(0, -1).join('/');
