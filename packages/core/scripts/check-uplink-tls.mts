/*
 * TLS through the uplink: the guest's own TLS engine over a gateway connection to a real Node TLS server (a CA made with openssl).
 * `pnpm check:uplink-tls` in packages/core (exits 1 when a check fails; set OWC_LIVE=1 to add a public host as a canary).
 *
 * Every prerequisite that cannot be built is a FAILED check, not a skipped one: a gate that answers 0 without running
 * lets the `&&` chain in package.json report success for a suite that never executed. Set OWC_ALLOW_TLS_SKIP=1 to
 * turn a missing openssl into a held (explicitly named, still failing) prerequisite instead of a silent pass.
 */
import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { OpenWebContainer } from '../src/index.ts';
import { createGateway } from '../../gateway/src/server.ts';
import { CA_ROOTS_PEM } from '../src/process/executors/node/runtime/capabilities/ca-roots.generated.ts';

const failures: string[] = [];
function check(name: string, ok: boolean, detail = ''): void {
    console.log(`CHECK ${ok ? 'PASS' : 'FAIL'} ${name}${detail === '' ? '' : ' -- ' + detail}`);
    if (!ok) failures.push(name);
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- a CA and a server certificate (ECDSA P-256), made with openssl
const dir = mkdtempSync(path.join(tmpdir(), 'owc-tls-'));
const file = (name: string) => path.join(dir, name);
try {
    writeFileSync(file('ca.cnf'), '[req]\ndistinguished_name=dn\nx509_extensions=v3\nprompt=no\n[dn]\nCN=OWC Test CA\n[v3]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\n');
    writeFileSync(file('leaf.cnf'), '[req]\ndistinguished_name=dn\nprompt=no\n[dn]\nCN=localhost\n');
    writeFileSync(file('leaf.ext'), 'basicConstraints=CA:FALSE\nkeyUsage=digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:localhost,DNS:host.docker.internal\n');
    const openssl = (...args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: 'pipe' });
    openssl('ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', 'ca.key');
    openssl('req', '-x509', '-new', '-key', 'ca.key', '-sha256', '-days', '30', '-config', 'ca.cnf', '-out', 'ca.pem');
    openssl('ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', 'leaf.key');
    openssl('req', '-new', '-key', 'leaf.key', '-config', 'leaf.cnf', '-out', 'leaf.csr');
    openssl('x509', '-req', '-in', 'leaf.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-days', '30', '-sha256', '-extfile', 'leaf.ext', '-out', 'leaf.pem');
} catch (error) {
    /* The fixture is a prerequisite, not an optional section: without it none of the checks below can run. */
    check('openssl can make the TLS check fixture', false, (error as Error).message.split('\n')[0]);
    if (process.env.OWC_ALLOW_TLS_SKIP === '1') {
        console.log(`HELD tls-over-uplink: openssl unavailable (${(error as Error).message.split('\n')[0]}); the suite did NOT pass`);
        process.exit(2);
    }
    console.log(`\n1 check(s) failed: openssl can make the TLS check fixture`);
    process.exit(1);
}
const ca = readFileSync(file('ca.pem'), 'utf8');
const key = readFileSync(file('leaf.key'), 'utf8');
const cert = readFileSync(file('leaf.pem'), 'utf8');
check('the bundled roots are the 145 Mozilla roots of this Node', CA_ROOTS_PEM.length === tls.rootCertificates.length && CA_ROOTS_PEM.every((pem, index) => pem === tls.rootCertificates[index].trim()), `${CA_ROOTS_PEM.length} vs ${tls.rootCertificates.length}`);

// ---- servers
let serverReceived = 0;
const hash = createHash('sha256');
const secureServer = tls.createServer({ key, cert, minVersion: 'TLSv1.3' }, (socket) => {
    socket.on('error', () => {});
    socket.on('data', (chunk) => { serverReceived += chunk.length; hash.update(chunk); socket.write(chunk); });
});
secureServer.listen(0, '127.0.0.1');
await once(secureServer, 'listening');
const securePort = (secureServer.address() as net.AddressInfo).port;
// a server that starts in plain text and upgrades when told to (the shape of Postgres, MySQL and SMTP)
const upgradeServer = net.createServer((raw) => {
    raw.on('error', () => {});
    raw.once('data', (first) => {
        if (first.toString().trim() !== 'STARTTLS') { raw.end('ERR\n'); return; }
        raw.write('OK\n');
        const secure = new tls.TLSSocket(raw, { isServer: true, key, cert, minVersion: 'TLSv1.3' } as tls.TLSSocketOptions);
        secure.on('error', () => {});
        secure.on('data', (chunk) => secure.write(Buffer.concat([Buffer.from('upgraded:'), chunk])));
    });
});
upgradeServer.listen(0, '127.0.0.1');
await once(upgradeServer, 'listening');
const upgradePort = (upgradeServer.address() as net.AddressInfo).port;

const gateway = createGateway({ policy: { allow: ['host.docker.internal:*'], aliases: { 'host.docker.internal': '127.0.0.1' } } });
const web = http.createServer((request, response) => { if (!gateway.handleRequest(request, response)) { response.writeHead(404); response.end(); } });
web.on('upgrade', (request, socket, head) => { if (!gateway.handleUpgrade(request, socket, head)) socket.destroy(); });
web.listen(0, '127.0.0.1');
await once(web, 'listening');
const gatewayPort = (web.address() as net.AddressInfo).port;

async function guest(source: string, bound = 90000): Promise<string> {
    const out: string[] = [];
    const container = new OpenWebContainer({ guestBudgetMs: 150000, uplink: { url: `ws://127.0.0.1:${gatewayPort}${gateway.path}`, token: gateway.token, retryMs: 100 } });
    container.onOutput((chunk: string) => { out.push(chunk); });
    container.createDirectory('/t');
    container.writeFile('/t/ca.pem', ca);
    container.writeFile('/t/main.js', source);
    await container.spawn('node', ['/t/main.js']);
    const end = Date.now() + bound;
    while (Date.now() < end && !/GUEST_DONE/.test(out.join(''))) await sleep(50);
    await container.dispose();
    return out.join('').replace(/\r/g, '');
}
const line = (output: string, prefix: string): string => output.split('\n').find((entry) => entry.startsWith(prefix)) ?? '';

// ---- verified handshake, rejection without the CA, roots visible to the program
{
    const output = await guest(`
const tls = require('tls'), fs = require('fs');
const ca = fs.readFileSync('/t/ca.pem', 'utf8');
console.log('roots', tls.rootCertificates.length, tls.getCACertificates('default').length, Object.isFrozen(tls.rootCertificates));
function run(label, options) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const s = tls.connect(Object.assign({ host: 'host.docker.internal', port: ${securePort}, servername: 'localhost' }, options));
    s.on('secureConnect', () => { console.log(label, 'secure', s.authorized, s.getProtocol(), s.authorizationError || 'none', Date.now() - t0, 'ms'); s.write('ping'); });
    s.on('data', (d) => { console.log(label, 'echo', String(d)); s.end(); });
    s.on('error', (e) => { console.log(label, 'error', e.code, e.message); });
    s.on('close', () => resolve());
  });
}
(async () => {
  await run('with-ca', { ca });
  await run('default-roots', {});
  await run('lenient', { rejectUnauthorized: false });
  await run('wrong-name', { ca, servername: 'other.example' });
  console.log('GUEST_DONE');
})();
`);
    check('guest tls.rootCertificates is the 145 Mozilla roots, frozen', line(output, 'roots') === 'roots 145 145 true', line(output, 'roots'));
    check('tls over the uplink: a handshake against the test CA verifies (TLSv1.3) and echoes', /^with-ca secure true TLSv1\.3 none/m.test(output) && /^with-ca echo ping/m.test(output), output.split('\n').filter((entry) => entry.startsWith('with-ca')).join(' | '));
    check('tls over the uplink: without a ca the default roots are used, and the test CA is not among them', /^default-roots error (UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_GET_ISSUER_CERT_LOCALLY|DEPTH_ZERO_SELF_SIGNED_CERT)/m.test(output), line(output, 'default-roots'));
    check('tls over the uplink: rejectUnauthorized false connects and reports the failed verification', /^lenient secure false TLSv1\.3 \S+/m.test(output) && !/^lenient secure false TLSv1\.3 none/m.test(output), line(output, 'lenient'));
    check('tls over the uplink: a certificate for another name is refused', /^wrong-name error ERR_TLS_CERT_ALTNAME_INVALID/m.test(output), line(output, 'wrong-name'));
}

// ---- a revocation list is refused, not ignored (a revoked certificate would be accepted)
{
    const output = await guest(`
const tls = require('tls');
try { tls.connect({ host: 'host.docker.internal', port: ${securePort}, servername: 'localhost', crl: '-----BEGIN X509 CRL-----\\nAAAA\\n-----END X509 CRL-----' }); console.log('crl accepted'); }
catch (e) { console.log('crl refused', e.code); }
console.log('GUEST_DONE');
`);
    check('tls: a crl option is refused (ERR_FEATURE_UNAVAILABLE_ON_PLATFORM), never silently ignored', /^crl refused ERR_FEATURE_UNAVAILABLE_ON_PLATFORM/m.test(output), line(output, 'crl'));
}

// ---- the upgrade of a live plain connection (Postgres SSLRequest, MySQL, SMTP STARTTLS)
{
    const output = await guest(`
const net = require('net'), tls = require('tls'), fs = require('fs');
const ca = fs.readFileSync('/t/ca.pem', 'utf8');
const plain = net.connect({ host: 'host.docker.internal', port: ${upgradePort} });
plain.once('connect', () => plain.write('STARTTLS\\n'));
plain.once('data', (d) => {
  console.log('plain reply', JSON.stringify(String(d)));
  const secure = tls.connect({ socket: plain, servername: 'localhost', ca });
  secure.on('secureConnect', () => { console.log('upgrade secure', secure.authorized, secure.getProtocol()); secure.write('after-upgrade'); });
  secure.on('data', (c) => { console.log('upgrade reply', String(c)); secure.end(); });
  secure.on('error', (e) => console.log('upgrade error', e.code, e.message));
  secure.on('close', () => console.log('GUEST_DONE'));
});
`);
    check('tls over the uplink: a plain connection upgraded in place completes TLS 1.3 and carries data', /^plain reply "OK\\n"/m.test(output) && /^upgrade secure true TLSv1\.3/m.test(output) && /^upgrade reply upgraded:after-upgrade/m.test(output), output.replace(/\n/g, ' | '));
}

// ---- bulk through TLS: the hash of 6 MiB survives the round trip and the writer is held by the wire
{
    const total = 6 * 1024 * 1024;
    serverReceived = 0;
    const output = await guest(`
const tls = require('tls'), fs = require('fs'), crypto = require('crypto');
const ca = fs.readFileSync('/t/ca.pem', 'utf8');
const s = tls.connect({ host: 'host.docker.internal', port: ${securePort}, servername: 'localhost', ca });
const chunk = Buffer.alloc(32 * 1024); for (let i = 0; i < chunk.length; i++) chunk[i] = (i * 7 + 3) & 255;
const total = ${total}; let sent = 0, back = 0, falses = 0; const h = crypto.createHash('sha256'); const t0 = Date.now();
function pump() { while (sent < total) { const ok = s.write(chunk); sent += chunk.length; if (!ok) { falses++; s.once('drain', pump); return; } } }
s.on('secureConnect', pump);
s.on('data', (d) => { back += d.length; h.update(d); if (back === total) { console.log('bulk', total, 'bytes in', Date.now() - t0, 'ms, writer waited', falses, 'times, hash', h.digest('hex').slice(0, 16)); s.end(); } });
s.on('error', (e) => console.log('bulk error', e.code, e.message));
s.on('close', () => console.log('GUEST_DONE'));
`, 150000);
    const expected = createHash('sha256');
    const chunk = Buffer.alloc(32 * 1024);
    for (let index = 0; index < chunk.length; index++) chunk[index] = (index * 7 + 3) & 255;
    for (let sent = 0; sent < total; sent += chunk.length) expected.update(chunk);
    const want = expected.digest('hex').slice(0, 16);
    check('tls over the uplink: 6 MiB goes out and comes back with the same hash', new RegExp(`^bulk ${total} bytes .* hash ${want}`, 'm').test(output) && serverReceived === total, line(output, 'bulk') || output.slice(0, 300));
}

// ---- a public host, with the roots and nothing else (a canary; needs the internet)
if (process.env.OWC_LIVE === '1') {
    const live = createGateway({});
    const liveWeb = http.createServer((request, response) => { if (!live.handleRequest(request, response)) { response.writeHead(404); response.end(); } });
    liveWeb.on('upgrade', (request, socket, head) => { if (!live.handleUpgrade(request, socket, head)) socket.destroy(); });
    liveWeb.listen(0, '127.0.0.1');
    await once(liveWeb, 'listening');
    const out: string[] = [];
    const container = new OpenWebContainer({ guestBudgetMs: 150000, uplink: { url: `ws://127.0.0.1:${(liveWeb.address() as net.AddressInfo).port}${live.path}`, token: live.token } });
    container.onOutput((chunk: string) => { out.push(chunk); });
    container.createDirectory('/t');
    container.writeFile('/t/main.js', `
const tls = require('tls');
for (const host of ['example.com', 'registry.npmjs.org']) {
  const s = tls.connect({ host, port: 443, servername: host });
  s.on('secureConnect', () => { console.log('live', host, s.authorized, s.getProtocol(), s.authorizationError || 'none', s.getPeerCertificate().subject && s.getPeerCertificate().subject.CN); s.end(); });
  s.on('error', (e) => console.log('live', host, 'error', e.code, e.message));
}
setTimeout(() => console.log('GUEST_DONE'), 20000);
`);
    await container.spawn('node', ['/t/main.js']);
    const end = Date.now() + 40000;
    while (Date.now() < end && !/GUEST_DONE/.test(out.join(''))) await sleep(100);
    const output = out.join('').replace(/\r/g, '');
    check('live: example.com verifies against the bundled roots', /live example\.com true TLSv1\.3/.test(output), output.replace(/\n/g, ' | '));
    /* informational: a server that accepts only TLS 1.2 answers this TLS 1.3-only engine with a protocol_version alert (known gap) */
    console.log('INFO ' + (output.split('\n').find((entry) => entry.startsWith('live registry.npmjs.org')) ?? 'live registry.npmjs.org: no answer'));
    await container.dispose();
    await live.close();
    liveWeb.closeAllConnections();
    liveWeb.close();
}

await gateway.close();
web.closeAllConnections();
web.close();
secureServer.close();
upgradeServer.close();
console.log(failures.length === 0 ? '\nall checks passed' : `\n${failures.length} check(s) failed: ${failures.join('; ')}`);
process.exit(failures.length === 0 ? 0 : 1);
