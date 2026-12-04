#!/usr/bin/env node
/*
 * Runs the uplink/gateway check suites as ONE gate and asserts that each suite actually ran.
 *
 * A suite that prints no CHECK lines, or exits 0 through a skipped prerequisite, used to be
 * indistinguishable from a passing suite when the scripts were joined with `&&`. This wrapper
 * makes the truth object explicit: every suite must exit 0, print at least its floor of CHECK
 * PASS lines, print no CHECK FAIL line and no HELD line. A HELD prerequisite is a failure here;
 * OWC_ALLOW_TLS_SKIP=1 allows the caller to mark the run held via exit code 2 instead, which is
 * still not a pass.
 */
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const gateway = resolve(root, '../gateway');
const tsx = resolve(root, 'node_modules/.bin/tsx');

/** Floors measured at the first green run of each suite. A suite that prints fewer lines did not run to completion. */
const SUITES = [
    { name: 'check-gateway', cwd: gateway, script: 'scripts/check-gateway.mts', floor: 202, env: {} },
    { name: 'check-wire', cwd: gateway, script: 'scripts/check-wire.mts', floor: 60, env: {} },
    { name: 'check-inbound', cwd: gateway, script: 'scripts/check-inbound.mts', floor: 32, env: {} },
    { name: 'check-gateway-fetch', cwd: gateway, script: 'scripts/check-gateway-fetch.mts', floor: 28, env: {} },
    { name: 'check-gateway-fixes', cwd: gateway, script: 'scripts/check-gateway-fixes.mts', floor: 34, env: {} },
    /* The streaming FETCH/FETCH_HEAD wire path: gateway frame half, then the core uplink client half. */
    { name: 'check-gateway-fetch-stream', cwd: gateway, script: 'scripts/check-gateway-fetch-stream.mts', floor: 37, env: {} },
    { name: 'check-uplink-fetch', cwd: root, script: 'scripts/check-uplink-fetch.mts', floor: 19, env: {} },
    { name: 'check-http-wire-route', cwd: root, script: 'scripts/check-http-wire-route.mts', floor: 15, env: {} },
    { name: 'check-uplink', cwd: root, script: 'scripts/check-uplink.mts', floor: 16, env: {} },
    { name: 'check-uplink-guest', cwd: root, script: 'scripts/check-uplink-guest.mts', floor: 18, env: {} },
    { name: 'check-uplink-inbound', cwd: root, script: 'scripts/check-uplink-inbound.mts', floor: 49, env: {} },
    { name: 'check-uplink-fixes', cwd: root, script: 'scripts/check-uplink-fixes.mts', floor: 17, env: {} },
    /* Virtual NIC / hostname / proxy-binding example and the node:cluster namespace casing fix. */
    { name: 'check-virtual-nic', cwd: root, script: 'scripts/check-virtual-nic.mts', floor: 29, env: {} },
    { name: 'check-cluster-namespace', cwd: root, script: 'scripts/check-cluster-namespace.mts', floor: 15, env: {} },
    { name: 'check-container-bridge', cwd: root, script: 'scripts/check-container-bridge.mts', floor: 7, env: {} },
    { name: 'check-gateway-fetch-bounds', cwd: gateway, script: 'scripts/check-gateway-fetch-bounds.mts', floor: 6, env: {} },
    /* OWC_LIVE=1 adds the public-host canary (needs the internet); the default gate is offline. */
    { name: 'check-uplink-tls', cwd: root, script: 'scripts/check-uplink-tls.mts',
      floor: process.env.OWC_LIVE === '1' ? 10 : 9, env: {} },
    /* The portable suite runs 15 checks. OWC_TLS_BASELINE_TREE adds the two-tree A/B control
       (19 checks) and is deliberately not inherited from the environment here: the gate is a
       reproducible offline witness, not a machine-load-sensitive comparison. */
    { name: 'check-tls-throughput', cwd: root, script: 'scripts/check-tls-throughput.mts',
      floor: 15, env: { OWC_TLS_BASELINE_TREE: '' } },
    /* A separate mock-QuickJS-context witness that the host bridge bounds the payload BEFORE it
       copies the guest ArrayBuffer into the host heap. */
    { name: 'check-tls-bridge-bound', cwd: root, script: 'scripts/check-tls-bridge-bound.mts',
      floor: 2, env: {} },
    /* The guest spine must fall back to the base64 capability when an older host bridge lacks
       capBytesOut, and must use the ArrayBuffer path when it is present. */
    { name: 'check-tls-fallback', cwd: root, script: 'scripts/check-tls-fallback.mts',
      floor: 3, env: {} },
];

const generated = [
    { name: 'uplink-protocol', cwd: root, command: 'node', args: ['scripts/build-uplink-protocol.mjs', '--check'] },
    { name: 'ca-roots', cwd: root, command: 'node', args: ['scripts/build-ca-roots.mjs', '--check'] },
];

function run(entry) {
    const command = entry.command || tsx;
    const args = entry.args || [entry.script];
    const result = spawnSync(command, args, {
        cwd: entry.cwd,
        env: { ...process.env, ...(entry.env || {}) },
        encoding: 'utf8',
        timeout: 20 * 60 * 1000,
        maxBuffer: 32 * 1024 * 1024,
    });
    const out = `${result.stdout || ''}${result.stderr || ''}`;
    const pass = (out.match(/^CHECK PASS /gm) || []).length;
    const fail = (out.match(/^CHECK FAIL /gm) || []).length;
    const held = (out.match(/^HELD /gm) || []).length;
    const notCompared = /not compared/i.test(out);
    return { ...result, out, pass, fail, held, notCompared };
}

let failed = 0;
let held = 0;
const summary = [];

for (const entry of generated) {
    const r = run(entry);
    /* A "not compared" answer is a held prerequisite, never a green generated-file check.
       build-ca-roots.mjs now exits 2 with a HELD line when its Node version differs. */
    const ok = r.status === 0 && r.error === undefined;
    if (!ok && !r.notCompared) failed++;
    if (r.notCompared) held++;
    summary.push(`${ok ? 'PASS' : r.notCompared ? 'HELD' : 'FAIL'} ${entry.name} exit=${r.status}${r.notCompared ? ' NOT COMPARED (held)' : ''}`);
    if (!ok && !r.notCompared) console.error(r.out.trim().slice(-1200));
}

for (const entry of SUITES) {
    const r = run(entry);
    const ok = r.status === 0 && r.error === undefined && r.fail === 0 && r.held === 0 && r.pass >= entry.floor;
    if (r.status === 2 && r.held > 0 && process.env.OWC_ALLOW_TLS_SKIP === '1') {
        held++;
        summary.push(`HELD ${entry.name} exit=2 pass=${r.pass} (explicitly held, NOT a pass)`);
        continue;
    }
    if (!ok) failed++;
    summary.push(`${ok ? 'PASS' : 'FAIL'} ${entry.name} exit=${r.status} pass=${r.pass} (floor ${entry.floor}) fail=${r.fail} held=${r.held}`);
    if (!ok) console.error(r.out.trim().slice(-2500));
}

console.log(summary.join('\n'));
console.log(`uplink gate: ${SUITES.length + generated.length} suites, ${failed} failed, ${held} held`);
if (failed > 0) process.exit(1);
if (held > 0) {
    console.log('HELD prerequisites are not a green gate; the run is reported as held, not complete');
    process.exit(2);
}
console.log('all uplink checks ran and passed');
