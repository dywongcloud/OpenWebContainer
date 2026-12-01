// Minimal browser stand-ins for the node builtins @babel/core imports for config/file loading (never reached with configFile:false, babelrc:false).
const fail = (what) => () => { throw Object.assign(new Error('browser stub: ' + what), { code: 'ENOENT' }); };
const norm = (p) => { const abs = p.startsWith('/'); const out = []; for (const s of p.split('/')) { if (!s || s === '.') continue; if (s === '..') out.pop(); else out.push(s); } return (abs ? '/' : '') + out.join('/'); };
const path = {
  sep: '/', delimiter: ':',
  resolve: (...a) => { let r = ''; for (let i = a.length - 1; i >= 0 && !r.startsWith('/'); i--) r = a[i] + (r ? '/' + r : ''); return norm(r.startsWith('/') ? r : '/' + r) || '/'; },
  join: (...a) => norm(a.filter(Boolean).join('/')) || '.', normalize: norm,
  dirname: (p) => { const i = p.lastIndexOf('/'); return i < 0 ? '.' : i === 0 ? '/' : p.slice(0, i); },
  basename: (p, ext) => { let b = p.slice(p.lastIndexOf('/') + 1); if (ext && b.endsWith(ext)) b = b.slice(0, -ext.length); return b; },
  extname: (p) => { const b = p.slice(p.lastIndexOf('/') + 1); const i = b.lastIndexOf('.'); return i > 0 ? b.slice(i) : ''; },
  isAbsolute: (p) => p.startsWith('/'), relative: (a, b) => b, parse: (p) => ({ root: p.startsWith('/') ? '/' : '', dir: path.dirname(p), base: path.basename(p), ext: path.extname(p), name: path.basename(p, path.extname(p)) }),
};
path.posix = path; path.win32 = path;
const fs = { existsSync: () => false, readFileSync: fail('readFileSync'), statSync: fail('statSync'), readdirSync: fail('readdirSync'), realpathSync: fail('realpathSync'), readFile: fail('readFile'), stat: fail('stat') };
const url = { fileURLToPath: (u) => String(u.href || u).replace(/^file:\/\//, ''), pathToFileURL: (p) => ({ href: 'file://' + p }) };
const mod = { createRequire: () => fail('require'), builtinModules: [], Module: class { } };
const generic = new Proxy({}, { get: (_, k) => (k === '__esModule' ? false : fail(String(k))) });
export default new Proxy({}, { get: (_, k) => ({ ...path, ...fs, ...url, ...mod })[k] ?? generic });
export const { sep, delimiter, resolve, join, normalize, dirname, basename, extname, isAbsolute, relative, parse, posix, win32 } = path;
export const { existsSync, readFileSync, statSync, readdirSync, realpathSync, readFile, stat } = fs;
export const { fileURLToPath, pathToFileURL } = url;
export const { createRequire, builtinModules, Module } = mod;
export const cpus = () => []; export const platform = () => 'browser'; export const EOL = '\n'; export const homedir = () => '/';
export const inspect = (v) => String(v); export const format = (...a) => a.join(' '); export const isDeepStrictEqual = () => false; export const deprecate = (f) => f;
export const performance = globalThis.performance;
