/*
 * Offline namespace check for the guest `node:cluster` factory (BF['cluster'] in
 * runtime/guest/modules/child.ts). It reads the source as text, parses the factory's own
 * assignments, and compares their keys and implied types with the public keys of the host
 * Node 24 cluster namespace. It starts no server, opens no socket and imports no guest code.
 * `tsx scripts/check-cluster-namespace.mts` in packages/core prints CHECK PASS lines,
 * INFO lines for the residual gaps, and exits 1 when a check fails.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(resolve(here, '../src/process/executors/node/runtime/guest/modules/child.ts'), 'utf8');
const failures: string[] = [];
let passed = 0;
function check(name: string, ok: boolean, detail = ''): void {
    console.log(`CHECK ${ok ? 'PASS' : 'FAIL'} ${name}${detail === '' ? '' : ' -- ' + detail}`);
    if (ok) passed++;
    else failures.push(name);
}
function info(line: string): void { console.log('INFO ' + line); }

/* The host Node 24.15.0 answer to `Object.keys(require('node:cluster'))`, measured with
   `node -e` and pinned here so a different Node version cannot silently change the suite. */
const PINNED_HOST_KEYS = [
    'SCHED_NONE', 'SCHED_RR', 'Worker', '_events', '_eventsCount', '_maxListeners',
    'disconnect', 'fork', 'isMaster', 'isPrimary', 'isWorker', 'schedulingPolicy',
    'settings', 'setupMaster', 'setupPrimary', 'workers',
].sort();
/* The types of those keys on host Node 24.15.0, in the same order. */
const PINNED_HOST_TYPES: Record<string, string> = {
    SCHED_NONE: 'number', SCHED_RR: 'number', Worker: 'function', _events: 'object',
    _eventsCount: 'number', _maxListeners: 'undefined', disconnect: 'function',
    fork: 'function', isMaster: 'boolean', isPrimary: 'boolean', isWorker: 'boolean',
    schedulingPolicy: 'number', settings: 'object', setupMaster: 'function',
    setupPrimary: 'function', workers: 'object',
};
/* `EE.call(cluster)` installs these three own names from the guest EventEmitter's init. */
const EMITTER_KEYS = ['_events', '_eventsCount', '_maxListeners'];
const EMITTER_TYPES: Record<string, string> = { _events: 'object', _eventsCount: 'number', _maxListeners: 'undefined' };
/* Host's ESM namespace adds this one key; the guest's host-side loader does the same. */
const ESM_EXTRA_KEY = 'default';

const factoryStart = source.indexOf("BF['cluster'] = function () {");
const factoryEnd = source.indexOf('\n};\n', factoryStart);
check('child.ts has exactly one cluster factory', factoryStart >= 0 && source.indexOf("BF['cluster'] = function () {", factoryStart + 1) === -1 && factoryEnd > factoryStart);
const body = factoryStart >= 0 && factoryEnd > factoryStart ? source.slice(factoryStart, factoryEnd) : '';
check('the factory inherits the guest EventEmitter and calls its constructor', /Object\.create\(EE\.prototype\)/.test(body) && /EE\.call\(cluster\)/.test(body));
check('the factory gets its worker-handle class from cpChildClass', /var Child = cpChildClass\(\);/.test(body));

const assignments = new Map<string, string>();
for (const match of body.matchAll(/^  cluster\.([A-Za-z_$][\w$]*) = (.*)$/gm)) assignments.set(match[1], match[2].replace(/;$/, '').trim());
const ownKeys = [...assignments.keys(), ...EMITTER_KEYS].sort();

/** Total type inference for the small set of right-hand sides this factory uses. */
function inferType(expression: string, known: Map<string, string>): string {
    if (/^function\b/.test(expression)) return 'function';
    if (/^undefined$/.test(expression)) return 'undefined';
    if (/^-?\d+(\.\d+)?$/.test(expression)) return 'number';
    if (/^\{\}$/.test(expression)) return 'object';
    if (/^!/.test(expression)) return 'boolean';
    if (/^(isWorker|cluster\.isWorker)$/.test(expression)) return 'boolean';
    if (/^Child$/.test(expression) || /^ChildProcess$/.test(expression)) return 'function';
    if (known.has(expression)) return known.get(expression) as string;
    const alias = /^cluster\.([\w$]+)$/.exec(expression);
    if (alias && known.has(alias[1])) return known.get(alias[1]) as string;
    return 'unknown';
}
const ownTypes = new Map<string, string>(EMITTER_KEYS.map((key) => [key, EMITTER_TYPES[key]]));
for (const [key, expression] of assignments) ownTypes.set(key, inferType(expression, ownTypes));

const host = createRequire(import.meta.url)('node:cluster') as Record<string, unknown>;
const liveKeys = Object.keys(host).sort();
check('the host is Node 24 and its cluster namespace matches the pinned measurement',
    /^24\./.test(process.versions.node) && liveKeys.join(',') === PINNED_HOST_KEYS.join(','),
    'node=' + process.versions.node + ' keys=' + liveKeys.length);
const pinnedTypeDiffs = liveKeys.filter((key) => typeof host[key] !== PINNED_HOST_TYPES[key]);
check('the pinned host type map matches the live Node 24 namespace', pinnedTypeDiffs.length === 0,
    'diffs=' + JSON.stringify(pinnedTypeDiffs));
check('host Node exposes Worker and does not expose worker',
    typeof host.Worker === 'function' && !Object.prototype.hasOwnProperty.call(host, 'worker'),
    'Worker=' + typeof host.Worker);
check('the guest factory exposes the host-Node Worker spelling', assignments.get('Worker') === 'Child', 'assignment=' + (assignments.get('Worker') ?? 'absent'));
check('the guest factory still exposes the historical worker spelling', assignments.has('worker') && assignments.get('worker') === 'undefined');
check('Worker is a function and worker is not the same key', ownTypes.get('Worker') === 'function' && ownTypes.get('worker') === 'undefined');
const missing = liveKeys.filter((key) => !ownKeys.includes(key));
check('every host Node 24 cluster key is accounted for by the guest factory', missing.length === 0, 'missing=' + JSON.stringify(missing));
const extras = ownKeys.filter((key) => !liveKeys.includes(key));
check('the only extra guest key is the preserved historical worker', extras.join(',') === 'worker', 'extras=' + JSON.stringify(extras));
const typeDiffs = liveKeys.filter((key) => ownTypes.get(key) !== typeof host[key]);
check('every host key has the same typeof in the guest factory', typeDiffs.length === 0, 'diffs=' + JSON.stringify(typeDiffs.map((key) => key + ':' + ownTypes.get(key) + '/' + typeof host[key])));
check('no other cluster key was dropped',
    ownKeys.join(',') === [...PINNED_HOST_KEYS, 'worker'].sort().join(','), 'guestKeys=' + ownKeys.length);
check('the loader-supplied ESM key leaves the guest one key longer than the host',
    ownKeys.length + 1 === liveKeys.length + 2 && ESM_EXTRA_KEY === 'default',
    'guestCjs=' + ownKeys.length + ' guestEsm=' + (ownKeys.length + 1) + ' hostCjs=' + liveKeys.length + ' hostEsm=' + (liveKeys.length + 1) + ' esmExtra=' + ESM_EXTRA_KEY);
check('fork, disconnect, setupPrimary, setupMaster and both policies keep their assignments',
    assignments.get('fork') === 'function (env) {' && assignments.get('disconnect') === 'function (callback) {'
    && assignments.get('setupPrimary') === 'function (settings) {' && assignments.get('setupMaster') === 'cluster.setupPrimary'
    && assignments.get('SCHED_NONE') === '1' && assignments.get('SCHED_RR') === '2');

info('residual gap: guest CJS keys=' + ownKeys.length + ', host CJS keys=' + liveKeys.length
    + '; the extra guest key is "worker" (the "default" ESM key is added by the host loader on both sides).');
info('residual gap: cluster.Worker aliases the parent-side cpChildClass() constructor; its name and arity differ from host Node\'s Worker, and a worker process\'s cluster.worker object is not an instance of it.');
info('out of scope here: the other builtin namespace divergences recorded in docs/reference/compatibility-notes.md (node:constants, fs, util, crypto, worker_threads, console, dns, net, dgram, http, path, assert, sqlite, wasi).');
console.log(`\n${passed} checks, ${failures.length} failed`);
console.log(failures.length === 0 ? '\nall checks passed' : `\n${failures.length} check(s) failed: ${failures.join('; ')}`);
if (failures.length > 0) process.exit(1);
