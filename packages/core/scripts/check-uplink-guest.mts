/*
 * Checks of the whole path a guest program takes to the outside: guest `net` -> hub -> uplink client -> gateway (a real one, over a real
 * WebSocket) -> real TCP servers. `pnpm check:uplink-guest` in packages/core (exits 1 when a check fails).
 */
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { OpenWebContainer } from '../src/index.ts';
import { createGateway, type Gateway } from '../../gateway/src/server.ts';

const failures: string[] = [];
function check(name: string, ok: boolean, detail = ''): void {
    console.log(`CHECK ${ok ? 'PASS' : 'FAIL'} ${name}${detail === '' ? '' : ' -- ' + detail}`);
    if (!ok) failures.push(name);
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- servers the guest will reach through the gateway
const MIB = 1024 * 1024;
let serverBehaviour: (socket: net.Socket) => void = (socket) => { socket.pipe(socket); };
const open: net.Socket[] = [];
const target = net.createServer((socket) => { open.push(socket); socket.on('error', () => {}); serverBehaviour(socket); });
target.listen(0, '127.0.0.1');
await once(target, 'listening');
const targetPort = (target.address() as net.AddressInfo).port;

// ---- the gateway, on an http server like the playground's
const gateway: Gateway = createGateway({ policy: { allow: ['host.docker.internal:*'], aliases: { 'host.docker.internal': '127.0.0.1' } } });
const web = http.createServer((request, response) => { if (!gateway.handleRequest(request, response)) { response.writeHead(404); response.end(); } });
web.on('upgrade', (request, socket, head) => { if (!gateway.handleUpgrade(request, socket, head)) socket.destroy(); });
web.listen(0, '127.0.0.1');
await once(web, 'listening');
const gatewayPort = (web.address() as net.AddressInfo).port;
const uplink = { url: `ws://127.0.0.1:${gatewayPort}${gateway.path}`, token: gateway.token, retryMs: 100 };

/** Runs a guest program in a fresh container that has the uplink and answers what it printed up to GUEST_DONE. */
async function guest(source: string, options: { uplink?: typeof uplink | undefined; bound?: number } = {}): Promise<{ output: string; container: OpenWebContainer }> {
    const out: string[] = [];
    const container = new OpenWebContainer({ guestBudgetMs: 120000, uplink: 'uplink' in options ? options.uplink : uplink });
    container.onOutput((chunk: string) => { out.push(chunk); });
    container.createDirectory('/t');
    container.writeFile('/t/main.js', source);
    await container.spawn('node', ['/t/main.js']);
    const end = Date.now() + (options.bound ?? 60000);
    while (Date.now() < end && !/GUEST_DONE/.test(out.join(''))) await sleep(50);
    return { output: out.join('').replace(/\r/g, ''), container };
}
const line = (output: string, prefix: string): string => output.split('\n').find((entry) => entry.startsWith(prefix)) ?? '';

// ---- echo, addresses, half close
{
    const { output, container } = await guest(`
const net = require('net');
const s = net.connect({ host: 'host.docker.internal', port: ${targetPort} });
s.on('connect', () => { console.log('addr', s.remoteAddress, s.remotePort === ${targetPort}, s.remoteFamily, typeof s.localPort, s.connecting); s.write('hello'); });
let got = '';
s.on('data', (d) => { got += d; if (got.length === 5) { console.log('echo', got); s.end(); } });
s.on('end', () => console.log('end event'));
s.on('close', (hadError) => { console.log('close', hadError); console.log('GUEST_DONE'); });
`);
    check('guest: connect by name reports the real peer and echoes', line(output, 'addr') === 'addr 127.0.0.1 true IPv4 number false' && line(output, 'echo') === 'echo hello', output.replace(/\n/g, ' | '));
    check('guest: end(), then the server\'s end, then close without error', /end event/.test(output) && /close false/.test(output), output.replace(/\n/g, ' | '));
    await container.dispose();
}

// ---- failures have the shape of a real socket's
{
    const closed = net.createServer();
    closed.listen(0, '127.0.0.1');
    await once(closed, 'listening');
    const deadPort = (closed.address() as net.AddressInfo).port;
    closed.close();
    await once(closed, 'close');
    gateway.policy.denyOwnPort(0);
    const { output, container } = await guest(`
const net = require('net');
function probe(label, opts) {
  return new Promise((resolve) => {
    const s = net.connect(opts);
    s.on('connect', () => { console.log(label, 'CONNECTED'); s.destroy(); });
    s.on('error', (e) => console.log(label, e.code, e.errno, e.syscall, JSON.stringify(e.message), e.address, e.port, e.hostname));
    s.on('close', () => resolve());
  });
}
(async () => {
  await probe('private', { host: '10.1.2.3', port: 5432 });
  await probe('metadata', { host: '169.254.169.254', port: 80 });
  await probe('missing', { host: 'nonexistent.invalid', port: 80 });
  await probe('policy-name', { host: 'localhost', port: 5432 });
  console.log('GUEST_DONE');
})();
`);
    check('guest: a private address is EACCES with the gateway\'s reason', /^private EACCES -13 connect "connect EACCES 10\.1\.2\.3:5432 \(.*private address.*\)" 10\.1\.2\.3 5432/m.test(output), line(output, 'private'));
    check('guest: the metadata address is EACCES', /^metadata EACCES -13 connect/m.test(output), line(output, 'metadata'));
    check('guest: an unknown name is ENOTFOUND with getaddrinfo\'s text and errno', /^missing ENOTFOUND -3008 getaddrinfo "getaddrinfo ENOTFOUND nonexistent\.invalid"/m.test(output), line(output, 'missing'));
    check('guest: localhost stays the container\'s own loopback (nothing listens there: ECONNREFUSED)', /^policy-name ECONNREFUSED/m.test(output), line(output, 'policy-name'));
    await container.dispose();
    const refused = await guest(`
const net = require('net');
const s = net.connect({ host: 'host.docker.internal', port: ${deadPort} });
s.on('error', (e) => console.log('refused', e.code, e.errno, e.syscall, JSON.stringify(e.message)));
s.on('close', () => console.log('GUEST_DONE'));
`);
    check('guest: a port nobody listens on is ECONNREFUSED -61 naming the host and port', /^refused ECONNREFUSED -61 connect "connect ECONNREFUSED host\.docker\.internal:\d+"/m.test(refused.output), line(refused.output, 'refused'));
    await refused.container.dispose();
}

// ---- a container without a gateway is what it was
{
    const { output, container } = await guest(`
const net = require('net');
const s = net.connect({ host: '93.184.216.34', port: 80 });
s.on('error', (e) => console.log('nogateway', e.code, JSON.stringify(e.message)));
s.on('close', () => console.log('GUEST_DONE'));
`, { uplink: undefined });
    check('no uplink: an outside address is ENETUNREACH exactly as before', /^nogateway ENETUNREACH "connect ENETUNREACH 93\.184\.216\.34:80"/m.test(output), line(output, 'nogateway'));
    await container.dispose();
}

// ---- receive backpressure: a guest that stops reading stops the sender
{
    let sentToGuest = 0;
    serverBehaviour = (socket) => {
        const chunk = Buffer.alloc(64 * 1024, 1);
        let remaining = 48 * MIB;
        const pump = () => {
            while (remaining > 0) {
                const ok = socket.write(chunk);
                sentToGuest += chunk.length;
                remaining -= chunk.length;
                if (!ok) { socket.once('drain', pump); return; }
            }
            socket.end();
        };
        pump();
    };
    const run = guest(`
const net = require('net');
const s = net.connect({ host: 'host.docker.internal', port: ${targetPort} });
let total = 0;
s.on('connect', () => { s.pause(); });
s.on('data', (d) => { total += d.length; });
s.on('end', () => { console.log('total', total); });
s.on('close', () => console.log('GUEST_DONE'));
setTimeout(() => { console.log('paused-for-1s readableLength', s.readableLength); s.resume(); }, 1500);
`, { bound: 90000 });
    await sleep(1000);
    const whilePaused = sentToGuest;
    const { output, container } = await run;
    /* what the server could write is what its own and the gateway's socket buffers took (kernel buffers of a few MiB, which vary with load) plus the window:
       the point is that it stops far short of the 48 MiB it has */
    check('receive: while the guest does not read, the server is held to the buffers and one window, not 48 MiB', whilePaused > 0 && whilePaused <= 16 * MIB, `${(whilePaused / MIB).toFixed(2)} MiB sent after 1 s`);
    check('receive: after the guest reads on, all 48 MiB arrive', line(output, 'total') === `total ${48 * MIB}`, line(output, 'total'));
    await container.dispose();
}

// ---- send backpressure: a server that does not read holds the writer
{
    let received = 0;
    let releaseServer: () => void = () => {};
    serverBehaviour = (socket) => {
        socket.pause();
        socket.on('data', (d) => { received += d.length; });
        releaseServer = () => socket.resume();
    };
    const run = guest(`
const net = require('net');
const s = net.connect({ host: 'host.docker.internal', port: ${targetPort} });
const chunk = Buffer.alloc(64 * 1024, 2);
let written = 0, falses = 0, drains = 0;
const total = 24 * 1024 * 1024;
function pump() {
  while (written < total) {
    const ok = s.write(chunk); written += chunk.length;
    if (!ok) { falses++; s.once('drain', () => { drains++; pump(); }); return; }
  }
  s.end();
}
s.on('connect', pump);
s.on('close', () => { console.log('writer written', written, 'falses', falses, 'drains', drains); console.log('GUEST_DONE'); });
setTimeout(() => console.log('writer blocked after', written), 1500);
`, { bound: 90000 });
    await sleep(2200);
    const heldAt = received;
    releaseServer();
    const { output, container } = await run;
    const blocked = Number((line(output, 'writer blocked after').match(/(\d+)$/) ?? [])[1] ?? 0);
    check('send: while the server does not read, the guest\'s writes stop within a few MiB', blocked > 0 && blocked <= 8 * MIB, `${(blocked / MIB).toFixed(2)} MiB written, server saw ${(heldAt / MIB).toFixed(2)}`);
    await sleep(300);
    check('send: once the server reads, everything (24 MiB) arrives and the writer saw false and drain', received === 24 * MIB && /falses [1-9]/.test(line(output, 'writer written')) && /drains [1-9]/.test(line(output, 'writer written')), `${received} bytes; ${line(output, 'writer written')}`);
    await container.dispose();
}

// ---- a server that writes and closes at once: 'connect' still comes first, then the data, then end and close (with a reader already attached)
{
    serverBehaviour = (socket) => { socket.end('banner\n'); };
    const { output, container } = await guest(`
const net = require('net');
const order = [];
const s = net.connect({ host: 'host.docker.internal', port: ${targetPort} });
s.on('data', (d) => order.push('data:' + String(d).trim()));
s.on('connect', () => order.push('connect'));
s.on('end', () => order.push('end'));
s.on('close', () => { order.push('close'); console.log('order', order.join(',')); console.log('GUEST_DONE'); });
s.on('error', (e) => order.push('error:' + e.code));
`);
    check('a server that writes and closes at once: connect, data, end, close in that order', line(output, 'order') === 'order connect,data:banner,end,close', line(output, 'order') || output.slice(0, 200));
    await container.dispose();
    serverBehaviour = (socket) => { socket.pipe(socket); };
}

// ---- a burst from a server that speaks first: several frames long, a reader attached in the same tick as connect(), byte-exact every time
{
    const sizes = [70000, 130000, 200000, 262144, 300000, 1048576];
    const reps = 6;
    const pattern = (size: number): Buffer => { const buffer = Buffer.alloc(size); for (let at = 0; at < size; at++) buffer[at] = (at * 7 + (at >>> 16)) & 255; return buffer; };
    let accepted = 0;
    serverBehaviour = (socket) => { const size = sizes[Math.floor(accepted++ / reps)] ?? 1; socket.end(pattern(size)); };
    const { output, container } = await guest(`
const net = require('net'), crypto = require('crypto');
const sizes = ${JSON.stringify(sizes)}, reps = ${reps};
function once() {
  return new Promise((resolve) => {
    const hash = crypto.createHash('sha256'); let length = 0, chunks = 0;
    const s = net.connect({ host: 'host.docker.internal', port: ${targetPort} });
    s.on('data', (d) => { hash.update(d); length += d.length; chunks++; });
    s.on('error', (e) => resolve('error ' + e.code));
    s.on('close', () => resolve(length + ' ' + chunks + ' ' + hash.digest('hex')));
  });
}
(async () => {
  for (const size of sizes) for (let r = 0; r < reps; r++) console.log('burst', size, r, await once());
  console.log('GUEST_DONE');
})();
`, { bound: 120000 });
    let wrong = 0;
    const lines = output.split('\n').filter((entry) => entry.startsWith('burst '));
    for (const entry of lines) {
        const [, size, , length, , digest] = entry.split(' ');
        const expected = createHash('sha256').update(pattern(Number(size))).digest('hex');
        if (Number(length) !== Number(size) || digest !== expected) wrong++;
    }
    check('server-first bursts of 70 KB to 1 MiB (36 connections) arrive byte-exact with a reader attached at once', lines.length === sizes.length * reps && wrong === 0, `${lines.length} runs, ${wrong} wrong; ${lines.find((entry) => !entry.endsWith(entry.split(' ')[5] ?? '')) ?? ''}`);
    await container.dispose();
    serverBehaviour = (socket) => { socket.pipe(socket); };
}

// ---- a pool: twelve connections and twelve lookups at once all succeed; numeric spellings of an address are not names
{
    const { output, container } = await guest(`
const net = require('net'), dns = require('dns');
let up = 0, failed = [];
const sockets = [];
for (let i = 0; i < 12; i++) {
  const s = net.connect({ host: 'host.docker.internal', port: ${targetPort} });
  s.on('connect', () => { up++; });
  s.on('error', (e) => failed.push(e.code));
  sockets.push(s);
}
let looked = 0, lookFailed = [];
for (let i = 0; i < 12; i++) dns.lookup('host.docker.internal', (e, a) => { if (e) lookFailed.push(e.code); else looked++; });
setTimeout(() => {
  console.log('pool connected', up, 'failed', failed.join('|') || 'none');
  console.log('pool lookups', looked, 'failed', lookFailed.join('|') || 'none');
  sockets.forEach((s) => s.destroy());
  const n = net.connect({ host: '2130706433', port: ${targetPort} });
  n.on('error', (e) => { console.log('numeric', e.code); });
  n.on('connect', () => console.log('numeric CONNECTED (wrong)'));
  setTimeout(() => console.log('GUEST_DONE'), 1500);
}, 3000);
`);
    check('a pool of 12 connections and 12 lookups of a gateway name all succeed (none fall to DNS-over-HTTPS and fail)', /pool connected 12 failed none/.test(output) && /pool lookups 12 failed none/.test(output), line(output, 'pool connected') + ' | ' + line(output, 'pool lookups'));
    check('a numeric spelling of an address (2130706433) is ENOTFOUND, as it was before the gateway, and never reaches the host loopback', /^numeric ENOTFOUND/m.test(output) && !/CONNECTED/.test(output), line(output, 'numeric'));
    await container.dispose();
}

// ---- when the program ends, its connections end
{
    serverBehaviour = (socket) => { socket.pipe(socket); };
    const before = gateway.stats().streams;
    const { container } = await guest(`
const net = require('net');
for (let i = 0; i < 3; i++) { const s = net.connect({ host: 'host.docker.internal', port: ${targetPort} }); s.on('error', () => {}); }
setTimeout(() => { console.log('GUEST_DONE'); process.exit(0); }, 600);
`);
    await sleep(500);
    check('exit: a program that exits with sockets open leaves no stream at the gateway', gateway.stats().streams === before, `${gateway.stats().streams} streams, was ${before}`);
    await container.dispose();
}

// ---- a gateway that goes away
{
    const alone = createGateway({ policy: { allow: [`host.docker.internal:${targetPort}`], aliases: { 'host.docker.internal': '127.0.0.1' } } });
    const aloneWeb = http.createServer((request, response) => { if (!alone.handleRequest(request, response)) { response.writeHead(404); response.end(); } });
    aloneWeb.on('upgrade', (request, socket, head) => { if (!alone.handleUpgrade(request, socket, head)) socket.destroy(); });
    aloneWeb.listen(0, '127.0.0.1');
    await once(aloneWeb, 'listening');
    const port = (aloneWeb.address() as net.AddressInfo).port;
    const run = guest(`
const net = require('net');
const s = net.connect({ host: 'host.docker.internal', port: ${targetPort} });
s.on('connect', () => console.log('connected'));
s.on('error', (e) => console.log('lost', e.code, e.syscall));
s.on('close', () => { console.log('closed'); console.log('GUEST_DONE'); });
`, { uplink: { url: `ws://127.0.0.1:${port}${alone.path}`, token: alone.token, retryMs: 100 } });
    await sleep(800);
    await alone.close();
    aloneWeb.closeAllConnections();
    aloneWeb.close();
    const { output, container } = await run;
    check('loss: a connection open when the gateway goes away fails with ECONNRESET and closes', /lost ECONNRESET read/.test(output) && /closed/.test(output), output.replace(/\n/g, ' | '));
    await container.dispose();
}

await gateway.close();
web.closeAllConnections();
web.close();
target.close();
for (const socket of open) socket.destroy();
console.log(failures.length === 0 ? '\nall checks passed' : `\n${failures.length} check(s) failed: ${failures.join('; ')}`);
process.exit(failures.length === 0 ? 0 : 1);
