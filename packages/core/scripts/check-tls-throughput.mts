/*
 * TLS record crypto throughput, and the correctness of the binary AEAD channel.
 *
 * Every measurement is a within-run ratio: the base64 capability path and the binary capability
 * path are timed in the SAME Node process on the SAME bytes, so machine load cannot favour one.
 * Absolute milliseconds are printed but never used as a gate. Correctness is checked first.
 *
 * OWC_TLS_BASELINE_TREE may name another tree's packages/core/src/index.ts. When set, an end-to-end
 * 4 MiB TLS round trip is run against both implementations on the same server and gateway in
 * alternating order; that is the control used for the published before/after figure. Without it the
 * suite still proves parity, error handling, a byte-exact end-to-end bulk transfer and the boundary
 * speedup, and is fully portable (no path outside this repository).
 */
import tls from 'node:tls';
import http from 'node:http';
import net from 'node:net';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { OpenWebContainer as FixedContainer } from '../src/index.ts';
import { createGateway } from '../../gateway/src/server.ts';
import { invokeSync, invokeSyncBytesOut } from '../src/process/executors/node/runtime/capabilities/dispatch.ts';
import { CAPABILITIES, BYTES_OUT_CAPABILITIES } from '../src/process/executors/node/runtime/capabilities/index.ts';

const failures: string[] = [];
function check(name: string, ok: boolean, detail = ''): void {
    console.log(`CHECK ${ok ? 'PASS' : 'FAIL'} ${name}${detail === '' ? '' : ' -- ' + detail}`);
    if (!ok) failures.push(name);
}

/* ---- narrow correctness checks on the new channel itself ---- */
const context = {} as never;
const b64 = (u: Uint8Array) => Buffer.from(u).toString('base64');
const plain = new Uint8Array(16384);
for (let i = 0; i < plain.length; i++) plain[i] = (i * 7 + 3) & 255;
const akey = new Uint8Array(16).fill(7);
const anonce = new Uint8Array(12).fill(3);
const aaad = new Uint8Array([23, 3, 3, 0, 0]);
const args = { alg: 'aes-128-gcm', key: b64(akey), nonce: b64(anonce), aad: b64(aaad) };
const argsJson = JSON.stringify(args);

check('the binary AEAD ops are reachable only through the binary registry',
    typeof BYTES_OUT_CAPABILITIES['tls.aead.sealBytes'] === 'function' &&
    typeof BYTES_OUT_CAPABILITIES['tls.aead.openBytes'] === 'function' &&
    CAPABILITIES['tls.aead.sealBytes'] === undefined && CAPABILITIES['tls.aead.openBytes'] === undefined);

const sealed = invokeSyncBytesOut('tls.aead.sealBytes', argsJson, plain, context);
check('binary seal answers raw bytes', sealed.ok && sealed.bytes.length === plain.length + 16, JSON.stringify(sealed).slice(0, 90));
if (sealed.ok) {
    const legacy = invokeSync('tls.aead.seal', JSON.stringify({ ...args, plaintext: b64(plain) }), context);
    const expectedCt = legacy.ok ? Buffer.from((legacy.value as { ciphertext: string }).ciphertext, 'base64') : Buffer.alloc(0);
    check('binary and base64 seal produce the identical ciphertext',
        expectedCt.length === sealed.bytes.length && Buffer.from(sealed.bytes).equals(expectedCt),
        `legacy=${expectedCt.length} binary=${sealed.bytes.length}`);
    const opened = invokeSyncBytesOut('tls.aead.openBytes', argsJson, sealed.bytes, context);
    check('binary open returns the exact plaintext', opened.ok && Buffer.from(opened.bytes).equals(Buffer.from(plain)));
    const corrupt = Uint8Array.from(sealed.bytes);
    corrupt[0] ^= 1;
    const refused = invokeSyncBytesOut('tls.aead.openBytes', argsJson, corrupt, context);
    check('a corrupted tag is refused with the TLS error code', !refused.ok && refused.code === 'ERR_TLS_BAD_RECORD_MAC');
    const short = invokeSyncBytesOut('tls.aead.openBytes', argsJson, new Uint8Array(3), context);
    check('a shorter-than-tag record is refused', !short.ok && short.code === 'ERR_TLS_BAD_RECORD_MAC');
    const oversize = invokeSyncBytesOut('tls.aead.sealBytes', argsJson, new Uint8Array(65537), context);
    check('an oversize record is refused before the cipher runs', !oversize.ok && oversize.code === 'ERR_TLS_INVALID_ARG');
    const malformed = invokeSyncBytesOut('tls.aead.sealBytes', JSON.stringify({ ...args, key: 'AAAA' }), plain, context);
    check('a wrong-length key is refused', !malformed.ok && malformed.code === 'ERR_TLS_INVALID_ARG');
    const unknown = invokeSyncBytesOut('net.write', argsJson, plain, context);
    check('an ordinary capability cannot be reached through the bytes channel', !unknown.ok && unknown.code === 'ERR_UNKNOWN_CAPABILITY');
    const proto = invokeSyncBytesOut('constructor', argsJson, plain, context);
    check('a prototype-key operation name is refused', !proto.ok && proto.code === 'ERR_UNKNOWN_CAPABILITY', JSON.stringify(proto).slice(0, 140));
    /* AAD is a 5-byte TLS record header; decoding a guest-chosen megabyte of base64 and running
       GHASH over it would be an unbounded host allocation even when the record body is bounded. */
    const longAad = 'A'.repeat(4 * Math.ceil(1024 * 1024 / 3));
    const wideAad = invokeSyncBytesOut('tls.aead.sealBytes', JSON.stringify({ ...args, aad: longAad }), plain, context);
    check('an oversize AAD is refused before decodeBase64 allocates',
        !wideAad.ok && wideAad.code === 'ERR_TLS_INVALID_ARG', JSON.stringify(wideAad).slice(0, 140));
    const shortAad = invokeSyncBytesOut('tls.aead.sealBytes', argsJson, plain, context);
    check('a normal 5-byte AAD still seals', shortAad.ok && shortAad.bytes.length === plain.length + 16);
}

/* The two capability paths, priced in one process. The guest's own b64enc/b64dec and the JSON
   round trip are included explicitly, so this measures the boundary the TLS record actually pays. */
{
    const N = 200;
    const encode = (u: Uint8Array) => Buffer.from(u).toString('base64');
    const decode = (s: string) => new Uint8Array(Buffer.from(s, 'base64'));
    let ct64 = new Uint8Array(0);
    let t = performance.now();
    for (let i = 0; i < N; i++) {
        const envelope = invokeSync('tls.aead.seal', JSON.stringify({ ...args, plaintext: encode(plain) }), context);
        ct64 = decode((JSON.parse(JSON.stringify(envelope)) as { value: { ciphertext: string } }).value.ciphertext);
    }
    const ms64 = performance.now() - t;
    let ctBin = new Uint8Array(0);
    t = performance.now();
    for (let i = 0; i < N; i++) {
        const envelope = invokeSyncBytesOut('tls.aead.sealBytes', argsJson, plain, context);
        if (envelope.ok) ctBin = envelope.bytes;
    }
    const msBin = performance.now() - t;
    const ratio = ms64 / Math.max(0.001, msBin);
    console.log(`BOUNDARY base64=${ms64.toFixed(1)} ms binary=${msBin.toFixed(1)} ms N=${N} RATIO=${ratio.toFixed(3)}`);
    check('the boundary ratio is at least 1.5x in the same process', ratio >= 1.5, `base64=${ms64.toFixed(1)} ms binary=${msBin.toFixed(1)} ms ratio=${ratio.toFixed(3)}`);
    check('both boundary paths produce the identical ciphertext', Buffer.from(ctBin).equals(Buffer.from(ct64)));
}

/* ---- a CA and a server certificate (ECDSA P-256), made with openssl ---- */
const dir = mkdtempSync(path.join(tmpdir(), 'owc-tls-throughput-'));
const file = (name: string) => path.join(dir, name);
writeFileSync(file('ca.cnf'), '[req]\ndistinguished_name=dn\nx509_extensions=v3\nprompt=no\n[dn]\nCN=OWC Throughput CA\n[v3]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n');
writeFileSync(file('leaf.cnf'), '[req]\ndistinguished_name=dn\nprompt=no\n[dn]\nCN=localhost\n');
writeFileSync(file('leaf.ext'), 'basicConstraints=CA:FALSE\nkeyUsage=digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:localhost,DNS:host.docker.internal\n');
const openssl = (...args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: 'pipe' });
openssl('ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', 'ca.key');
openssl('req', '-x509', '-new', '-key', 'ca.key', '-sha256', '-days', '30', '-config', 'ca.cnf', '-out', 'ca.pem');
openssl('ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', 'leaf.key');
openssl('req', '-new', '-key', 'leaf.key', '-config', 'leaf.cnf', '-out', 'leaf.csr');
openssl('x509', '-req', '-in', 'leaf.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-days', '30', '-sha256', '-extfile', 'leaf.ext', '-out', 'leaf.pem');
const ca = readFileSync(file('ca.pem'), 'utf8');
const key = readFileSync(file('leaf.key'), 'utf8');
const cert = readFileSync(file('leaf.pem'), 'utf8');

const TOTAL = 4 * 1024 * 1024;
let serverReceived = 0;
const secure = tls.createServer({ key, cert, minVersion: 'TLSv1.3' }, (socket) => {
    socket.on('error', () => {});
    socket.on('data', (chunk) => { serverReceived += chunk.length; socket.write(chunk); });
});
secure.listen(0, '127.0.0.1');
await once(secure, 'listening');
const securePort = (secure.address() as net.AddressInfo).port;

const gateway = createGateway({ policy: { allow: ['host.docker.internal:*'], aliases: { 'host.docker.internal': '127.0.0.1' } } });
const web = http.createServer((request, response) => { if (!gateway.handleRequest(request, response)) { response.writeHead(404); response.end(); } });
web.on('upgrade', (request, socket, head) => { if (!gateway.handleUpgrade(request, socket, head)) socket.destroy(); });
web.listen(0, '127.0.0.1');
await once(web, 'listening');
const gatewayPort = (web.address() as net.AddressInfo).port;

const expected = createHash('sha256');
const chunk = Buffer.alloc(32 * 1024);
for (let i = 0; i < chunk.length; i++) chunk[i] = (i * 7 + 3) & 255;
for (let sent = 0; sent < TOTAL; sent += chunk.length) expected.update(chunk);
const want = expected.digest('hex').slice(0, 16);

type Result = { ms: number; hash: string; received: number; done: boolean };
async function run(Ctor: typeof FixedContainer, label: string): Promise<Result> {
    serverReceived = 0;
    const out: string[] = [];
    const container = new Ctor({ guestBudgetMs: 180000, uplink: { url: `ws://127.0.0.1:${gatewayPort}${gateway.path}`, token: gateway.token, retryMs: 100 } });
    container.onOutput((chunk: string) => { out.push(chunk); });
    container.createDirectory('/t');
    container.writeFile('/t/ca.pem', ca);
    container.writeFile('/t/main.js', `
const tls = require('tls'), fs = require('fs'), crypto = require('crypto');
const ca = fs.readFileSync('/t/ca.pem', 'utf8');
const s = tls.connect({ host: 'host.docker.internal', port: ${securePort}, servername: 'localhost', ca });
const chunk = Buffer.alloc(32 * 1024); for (let i = 0; i < chunk.length; i++) chunk[i] = (i * 7 + 3) & 255;
const total = ${TOTAL}; let sent = 0, back = 0, falses = 0;
const h = crypto.createHash('sha256'); const t0 = Date.now();
function pump() { while (sent < total) { const ok = s.write(chunk); sent += chunk.length; if (!ok) { falses++; s.once('drain', pump); return; } } }
s.on('secureConnect', pump);
s.on('data', (d) => { back += d.length; h.update(d); if (back === total) { console.log('BULK', total, 'bytes in', Date.now() - t0, 'ms, waited', falses, 'hash', h.digest('hex').slice(0, 16)); s.end(); } });
s.on('error', (e) => console.log('BULK_ERROR', e.code, e.message));
s.on('close', () => console.log('GUEST_DONE'));
`);
    await container.spawn('node', ['/t/main.js']);
    const end = Date.now() + 120000;
    while (Date.now() < end && !/GUEST_DONE/.test(out.join(''))) await new Promise((r) => setTimeout(r, 50));
    await container.dispose();
    const text = out.join('').replace(/\r/g, '');
    const bulk = text.split('\n').find((entry) => entry.startsWith('BULK ')) ?? '';
    const ms = Number((bulk.match(/bytes in (\d+) ms/) ?? [])[1] ?? '-1');
    const hash = (bulk.match(/hash ([0-9a-f]{16})/) ?? [])[1] ?? '';
    console.log(`RUN ${label} ${bulk || text.slice(0, 200)}`);
    return { ms, hash, received: serverReceived, done: /GUEST_DONE/.test(text) && ms >= 0 };
}

const median = (values: number[]): number => {
    if (values.length === 0) return -1;
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
};
const correct = (label: string, result: Result): void => {
    check(`${label}: 4 MiB round trip completes with the same hash and byte count`,
        result.done && result.hash === want && result.received === TOTAL,
        `ms=${result.ms} hash=${result.hash} want=${want} received=${result.received} total=${TOTAL}`);
};

const baselinePath = process.env.OWC_TLS_BASELINE_TREE;
if (baselinePath) {
    const baseline = await import(baselinePath) as { OpenWebContainer: typeof FixedContainer };
    const implementations = [
        { name: 'published', Ctor: baseline.OpenWebContainer },
        { name: 'binary-aead', Ctor: FixedContainer }
    ];
    /* Alternate the order so a warming machine cannot favour one side. */
    const results: Record<string, number[]> = { published: [], 'binary-aead': [] };
    for (const label of ['published', 'binary-aead', 'binary-aead', 'published']) {
        const impl = implementations.find((entry) => entry.name === label)!;
        const result = await run(impl.Ctor, label);
        correct(label, result);
        if (result.done && result.ms >= 0) results[label].push(result.ms);
    }
    const baseMs = median(results.published);
    const fixedMs = median(results['binary-aead']);
    const ratio = baseMs / Math.max(1, fixedMs);
    console.log(`MEDIAN published=${baseMs} ms binary-aead=${fixedMs} ms RATIO=${ratio.toFixed(3)}`);
    check('the binary AEAD path is faster in the same run', ratio >= 1.5,
        `published=${baseMs} ms, binary-aead=${fixedMs} ms, ratio=${ratio.toFixed(3)}`);
} else {
    const result = await run(FixedContainer, 'binary-aead');
    correct('binary-aead', result);
}

await gateway.close();
web.closeAllConnections();
web.close();
secure.close();
console.log(failures.length === 0 ? '\nall checks passed' : `\n${failures.length} check(s) failed: ${failures.join('; ')}`);
process.exit(failures.length === 0 ? 0 : 1);
