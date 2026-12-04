/*
 * Bounded offline checks of the core uplink's streaming FETCH capability against the REAL gateway
 * over a real authenticated WebSocket: request and response bodies both cross the CREDIT window,
 * FETCH_HEAD is validated before DATA, failures arrive as errno-shaped UplinkError values, and a
 * TCP relay on the same session keeps its own disjoint stream state. Everything is loopback, with
 * no browser, no secrets in output and no module-level state.
 */
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { createGateway } from '../../gateway/src/server.ts';
import { GatewayClient } from '../src/network/uplink/client.ts';
import * as P from '../src/network/uplink/protocol.ts';
import type { UplinkError, UplinkFetch, UplinkFetchHandlers, UplinkStreamHandlers } from '../src/network/uplink/types.ts';

const failures: string[] = [];
function check(name: string, ok: boolean, detail = ''): void {
    console.log(`CHECK ${ok ? 'PASS' : 'FAIL'} ${name}${detail === '' ? '' : ' -- ' + detail}`);
    if (!ok) failures.push(name);
}
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
async function until(predicate: () => boolean, ms = 8000): Promise<boolean> {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (predicate()) return true; await sleep(5); }
    return predicate();
}

const WINDOW = 2048;
const MAX_FRAME = 4096;
const REQUEST = Buffer.alloc(40 * 1024, 0x61);
const RESPONSE = Buffer.alloc(100 * 1024, 0x62);

/** One exchange's observations; `consume` decides whether onData grants CREDIT. */
class FetchRecorder implements UplinkFetchHandlers {
    head: P.FetchHead | null = null;
    readonly chunks: Uint8Array[] = [];
    ended = false;
    closed = false;
    closeCalls = 0;
    error: UplinkError | undefined;
    handle: UplinkFetch | null = null;
    constructor(private readonly consume: boolean) {}
    onHead(head: P.FetchHead): void { this.head = head; }
    onData(bytes: Uint8Array): void {
        this.chunks.push(new Uint8Array(bytes));
        if (this.consume) this.handle?.consumed(bytes.length);
    }
    onEnd(): void { this.ended = true; }
    onClose(error?: UplinkError): void { this.closed = true; this.closeCalls++; this.error = error; }
    get received(): number { return this.chunks.reduce((sum, chunk) => sum + chunk.length, 0); }
    get body(): Buffer { return Buffer.concat(this.chunks); }
}

const slowSockets = new Set<net.Socket>();
const local = http.createServer((req, res) => {
    const url = req.url ?? '/';
    if (url.startsWith('/large')) { res.writeHead(200, { 'content-type': 'application/octet-stream' }); res.end(RESPONSE); return; }
    if (url.startsWith('/slow')) {
        const socket = req.socket;
        slowSockets.add(socket);
        socket.once('close', () => slowSockets.delete(socket));
        return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('error', () => {});
    req.on('end', () => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end(Buffer.concat(chunks)); });
});
local.listen(0, '127.0.0.1');
await once(local, 'listening');
const localPort = (local.address() as net.AddressInfo).port;
const url = (path: string) => `http://127.0.0.1:${localPort}${path}`;

const gateway = createGateway({
    policy: { allow: ['127.0.0.1:*'] }, log: () => {},
    limits: { window: WINDOW, maxFrame: MAX_FRAME, maxFetchBodyBytes: 128 * 1024, maxFetchStreamsPerSession: 4, halfOpenTimeoutMs: 400 },
});
const server = http.createServer((req, res) => { if (!gateway.handleRequest(req, res)) { res.writeHead(404); res.end(); } });
server.on('upgrade', (req, socket, head) => { if (!gateway.handleUpgrade(req, socket, head)) socket.destroy(); });
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const gatewayPort = (server.address() as net.AddressInfo).port;
const client = new GatewayClient({ url: `ws://127.0.0.1:${gatewayPort}${gateway.path}`, token: gateway.token, retryMs: 50 });
const other = new GatewayClient({ url: `ws://127.0.0.1:${gatewayPort}${gateway.path}`, token: gateway.token, retryMs: 50 });

function start(recorder: FetchRecorder, owner: GatewayClient, request: P.FetchRequest): UplinkFetch {
    const handle = owner.fetch(request, recorder);
    recorder.handle = handle;
    return handle;
}

try {
    const typesText = readFileSync(new URL('../src/network/uplink/types.ts', import.meta.url), 'utf8');
    const indexText = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
    check('typed legacy uplink: fetch is OPTIONAL on Uplink', /fetch\?\(request: FetchRequest, handlers: UplinkFetchHandlers\): UplinkFetch;/.test(typesText));
    check('public API: streaming types are exported from the core entry',
        /UplinkFetch, UplinkFetchHandlers/.test(indexText) && /FetchRequest, FetchHead/.test(indexText));

    // ---- a first exchange opens the session and advertises the feature
    const first = new FetchRecorder(true);
    const handle = start(first, client, { method: 'GET', url: url('/echo'), headers: [], body: false, redirect: 'manual' });
    await until(() => first.closed);
    check('WELCOME: the client sees the fetch feature', client.session()?.features.includes('fetch') === true);
    check('FETCH_HEAD: status, statusText, url and redirected', first.head?.status === 200 && first.head?.statusText === 'OK'
        && first.head?.url === url('/echo') && first.head?.redirected === false);
    check('unary exchange: END then exactly one clean close', first.ended && first.closed && first.closeCalls === 1 && first.error === undefined,
        JSON.stringify(first.error));

    // ---- CREDIT stall at one window when the owner does not consume
    const stalled = new FetchRecorder(false);
    const stalledHandle = start(stalled, client, { method: 'GET', url: url('/large'), headers: [], body: false, redirect: 'manual' });
    await until(() => stalled.received > 0);
    await sleep(300);
    check('CREDIT stall: no more than one window is delivered without consumed()', stalled.received > 0 && stalled.received <= WINDOW,
        `bytes=${stalled.received}`);
    // onData does not grant credit in this recorder: a bounded pump grants it for each new chunk
    let granted = 0;
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
        while (granted < stalled.chunks.length) stalledHandle.consumed(stalled.chunks[granted++].length);
        if (stalled.closed || stalled.body.length === RESPONSE.length) break;
        await sleep(5);
    }
    check('CREDIT: consumed() releases the rest of a 100 KiB body', stalled.body.equals(RESPONSE),
        `bytes=${stalled.body.length}`);
    check('CREDIT: END and one clean close after the body', stalled.ended && stalled.closed && stalled.closeCalls === 1);

    // ---- automatic consumption in onData: request body and response body both cross the window
    const duplex = new FetchRecorder(true);
    const duplexHandle = start(duplex, client, { method: 'POST', url: url('/echo'), headers: [['content-type', 'text/plain']], body: true, redirect: 'manual' });
    duplexHandle.write(new Uint8Array(REQUEST));
    duplexHandle.end();
    await until(() => duplex.closed);
    check('duplex: 40 KiB request body was streamed over CREDIT and echoed byte-identically', duplex.body.equals(REQUEST),
        `bytes=${duplex.body.length}`);
    check('duplex: the queue drained with no residual bytes', duplexHandle.queued === 0);
    check('duplex: one head, END and one clean close', duplex.head !== null && duplex.ended && duplex.closeCalls === 1 && duplex.error === undefined);

    // ---- handler exceptions are reported as failures, not thrown through the socket message event
    const throwing = new FetchRecorder(true);
    throwing.onHead = () => { throw new Error('a deliberately failing handler'); };
    start(throwing, client, { method: 'GET', url: url('/echo'), headers: [], body: false, redirect: 'manual' });
    await until(() => throwing.closed);
    check('handler failure: one ECONNRESET close, not an escape through the socket', throwing.closeCalls === 1 && throwing.error?.code === 'ECONNRESET',
        JSON.stringify(throwing.error));

    // ---- strict local validation and policy refusals
    const invalid = new FetchRecorder(true);
    start(invalid, client, { method: 'GET', url: '', headers: [], body: false, redirect: 'manual' });
    await until(() => invalid.closed);
    check('invalid request: refused locally as EINVAL exactly once', invalid.closeCalls === 1 && invalid.error?.code === 'EINVAL'
        && invalid.head === null, JSON.stringify(invalid.error));
    const denied = new FetchRecorder(true);
    start(denied, client, { method: 'GET', url: 'http://169.254.169.254/', headers: [], body: false, redirect: 'manual' });
    await until(() => denied.closed);
    check('policy: a blocked address closes as EACCES with no head', denied.closeCalls === 1 && denied.error?.code === 'EACCES' && denied.head === null,
        JSON.stringify(denied.error));
    const redirect = new FetchRecorder(true);
    start(redirect, client, { method: 'GET', url: url('/echo'), headers: [], body: false, redirect: 'follow' });
    await until(() => redirect.closed);
    check('redirect mode is carried on the wire (a 200 stays a 200)', redirect.head?.status === 200 && redirect.error === undefined);

    // ---- early destroy aborts the upstream request and does not call onClose
    const abandoned = new FetchRecorder(true);
    const abandonedHandle = start(abandoned, client, { method: 'GET', url: url('/slow'), headers: [], body: false, redirect: 'manual' });
    await until(() => slowSockets.size > 0);
    abandonedHandle.destroy(true);
    await until(() => slowSockets.size === 0);
    check('destroy: the unanswered upstream request is aborted', slowSockets.size === 0);
    check('destroy: the owner asked for it, so onClose is not called', abandoned.closeCalls === 0);

    // ---- a TCP relay on the SAME client keeps its own disjoint stream state
    const echo = net.createServer((socket) => socket.pipe(socket));
    echo.listen(0, '127.0.0.1');
    await once(echo, 'listening');
    const echoPort = (echo.address() as net.AddressInfo).port;
    const relay: UplinkStreamHandlers = {
        onConnected: () => {},
        onData: () => {},
        onEnd: () => {},
        onClose: () => {},
    };
    const tcp = client.connect('127.0.0.1', echoPort, 0, relay);
    tcp.write(new TextEncoder().encode('still a tcp relay'));
    await sleep(100);
    const coexisting = new FetchRecorder(true);
    start(coexisting, client, { method: 'GET', url: url('/echo'), headers: [], body: false, redirect: 'manual' });
    await until(() => coexisting.closed);
    check('coexistence: a TCP stream and a FETCH exchange run on one session', coexisting.head?.status === 200 && coexisting.error === undefined);
    tcp.destroy();
    await new Promise<void>((resolve) => echo.close(() => resolve()));

    // ---- disjoint clients: an independent session carries its own exchange
    const independent = new FetchRecorder(true);
    start(independent, other, { method: 'GET', url: url('/echo'), headers: [], body: false, redirect: 'manual' });
    await until(() => independent.closed);
    check('disjoint state: a second GatewayClient has its own fetch exchange', independent.head?.status === 200 && independent.closeCalls === 1);
    check('disjoint state: the first client still has its WELCOME', client.session()?.features.includes('fetch') === true);

    // ---- a lost session fails every live exchange once (reconfigure replaces the config)
    const inFlight = new FetchRecorder(true);
    start(inFlight, other, { method: 'GET', url: url('/slow'), headers: [], body: false, redirect: 'manual' });
    await until(() => slowSockets.size > 0);
    other.reconfigure({ url: `ws://127.0.0.1:${gatewayPort}${gateway.path}`, token: gateway.token, retryMs: 40 });
    await until(() => inFlight.closed);
    check('session replacement: the live exchange fails exactly once', inFlight.closeCalls === 1 && inFlight.error !== undefined,
        JSON.stringify(inFlight.error));
} finally {
    client.close();
    other.close();
    await gateway.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    local.closeAllConnections();
    await new Promise<void>((resolve) => local.close(() => resolve()));
}
if (failures.length > 0) {
    console.error(`${failures.length} checks failed`);
    process.exit(1);
}
console.log('all checks passed');
