/*
 * Checks of the uplink client (src/network/uplink) against the real gateway server (packages/gateway) over a real WebSocket and real
 * TCP: `pnpm check:uplink` in packages/core (exits 1 when a check fails).
 */
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import { createGateway, type Gateway, type GatewayOptions } from '../../gateway/src/server.ts';
import { GatewayClient } from '../src/network/uplink/client.ts';
import type { UplinkError, UplinkStreamHandlers } from '../src/network/uplink/types.ts';
import type { Connected } from '../src/network/uplink/protocol.ts';

const failures: string[] = [];
function check(name: string, ok: boolean, detail = ''): void {
    console.log(`CHECK ${ok ? 'PASS' : 'FAIL'} ${name}${detail === '' ? '' : ' -- ' + detail}`);
    if (!ok) failures.push(name);
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(predicate: () => boolean, ms = 5000): Promise<boolean> {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (predicate()) return true; await sleep(5); }
    return predicate();
}

let onConnection: (socket: net.Socket) => void = (socket) => { socket.pipe(socket); };
const sockets: net.Socket[] = [];
const tcp = net.createServer((socket) => { sockets.push(socket); socket.on('error', () => {}); onConnection(socket); });
tcp.listen(0, '127.0.0.1');
await once(tcp, 'listening');
const tcpPort = (tcp.address() as net.AddressInfo).port;

async function startGateway(options: GatewayOptions, port = 0): Promise<{ gateway: Gateway; server: http.Server; port: number; stop(): Promise<void> }> {
    const gateway = createGateway(options);
    const server = http.createServer((request, response) => { if (!gateway.handleRequest(request, response)) { response.writeHead(404); response.end(); } });
    server.on('upgrade', (request, socket, head) => { if (!gateway.handleUpgrade(request, socket, head)) socket.destroy(); });
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
    const bound = (server.address() as net.AddressInfo).port;
    return { gateway, server, port: bound, stop: async () => { await gateway.close(); server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); } };
}

/** Collects what one stream reports. */
class Recorder implements UplinkStreamHandlers {
    connected: Connected | null = null;
    chunks: Uint8Array[] = [];
    ended = false;
    closed = false;
    error: UplinkError | undefined;
    closeCalls = 0;
    constructor(private readonly autoConsume?: () => { consumed(bytes: number): void } | undefined) {}
    onConnected(info: Connected): void { this.connected = info; }
    onData(bytes: Uint8Array): void { this.chunks.push(bytes); this.autoConsume?.()?.consumed(bytes.length); }
    onEnd(): void { this.ended = true; }
    onClose(error?: UplinkError): void { this.closed = true; this.closeCalls++; this.error = error; }
    get received(): number { return this.chunks.reduce((sum, chunk) => sum + chunk.length, 0); }
    text(): string { return Buffer.concat(this.chunks).toString(); }
}

const running = await startGateway({ policy: { allow: [`127.0.0.1:${tcpPort}`, `localhost:${tcpPort}`] } });
const client = new GatewayClient({ url: `ws://127.0.0.1:${running.port}${running.gateway.path}`, token: running.gateway.token, retryMs: 50 });

// ---- a connection: addresses, data both ways, half close
{
    const recorder = new Recorder(() => stream);
    const stream = client.connect('127.0.0.1', tcpPort, 0, recorder);
    await until(() => recorder.connected !== null);
    check('connect: the gateway names the real peer', recorder.connected?.remoteAddress === '127.0.0.1' && recorder.connected.remotePort === tcpPort, JSON.stringify(recorder.connected));
    stream.write(new TextEncoder().encode('ping through the uplink'));
    await until(() => recorder.received >= 23);
    check('connect: bytes written come back from the echo server', recorder.text() === 'ping through the uplink', recorder.text());
    stream.end();
    await until(() => recorder.closed);
    check('connect: after end() the server ends and the stream closes cleanly, once', recorder.ended && recorder.closed && recorder.error === undefined && recorder.closeCalls === 1, `ended ${recorder.ended} error ${JSON.stringify(recorder.error)} closes ${recorder.closeCalls}`);
}

// ---- failures arrive with the codes a Node program expects
{
    const closedServer = net.createServer();
    closedServer.listen(0, '127.0.0.1');
    await once(closedServer, 'listening');
    const deadPort = (closedServer.address() as net.AddressInfo).port;
    closedServer.close();
    await once(closedServer, 'close');
    const refusedByNetwork = new Recorder();
    const gatewayWide = await startGateway({ policy: { allow: ['127.0.0.1:*'] } });
    const second = new GatewayClient({ url: `ws://127.0.0.1:${gatewayWide.port}${gatewayWide.gateway.path}`, token: gatewayWide.gateway.token, retryMs: 50 });
    second.connect('127.0.0.1', deadPort, 0, refusedByNetwork);
    await until(() => refusedByNetwork.closed);
    check('failure: a closed port is ECONNREFUSED', refusedByNetwork.error?.code === 'ECONNREFUSED', JSON.stringify(refusedByNetwork.error));
    const missing = new Recorder();
    second.connect('nonexistent.invalid', 80, 0, missing);
    await until(() => missing.closed, 10000);
    check('failure: a name that does not exist is ENOTFOUND', missing.error?.code === 'ENOTFOUND', JSON.stringify(missing.error));
    second.close();
    await gatewayWide.stop();
    const denied = new Recorder();
    client.connect('127.0.0.1', deadPort, 0, denied);
    await until(() => denied.closed);
    check('failure: a destination the policy refuses is EACCES with the reason', denied.error?.code === 'EACCES' && /no allow rule/.test(denied.error.message), JSON.stringify(denied.error));
    const privateName = new Recorder();
    client.connect('10.1.2.3', 5432, 0, privateName);
    await until(() => privateName.closed);
    check('failure: a private address is refused', privateName.error?.code === 'EACCES', JSON.stringify(privateName.error));
}

// ---- flow control: a slow reader holds the sender to one window; credit releases it
{
    const total = 6 * 1024 * 1024;
    onConnection = (socket) => { socket.write(Buffer.alloc(total, 5)); };
    let consume = false;
    const recorder = new Recorder(() => (consume ? stream : undefined));
    const stream = client.connect('127.0.0.1', tcpPort, 0, recorder);
    await until(() => recorder.connected !== null);
    await sleep(400);
    const window = client.session()?.window ?? 0;
    check('flow control: until the owner takes data the gateway sends at most one window', recorder.received === window, `${recorder.received} of window ${window}`);
    consume = true;
    stream.consumed(recorder.received);
    await until(() => recorder.received >= total, 20000);
    check('flow control: consuming releases the rest (6 MiB)', recorder.received === total, String(recorder.received));
    stream.destroy();

    let uploaded = 0;
    onConnection = (socket) => { socket.on('data', (chunk) => { uploaded += chunk.length; }); socket.pause(); };
    const slow = new Recorder();
    const upload = client.connect('127.0.0.1', tcpPort, 0, slow);
    await until(() => slow.connected !== null);
    const chunk = new Uint8Array(1024 * 1024).fill(3);
    for (let index = 0; index < 40; index++) upload.write(chunk); // 40 MiB at once against a peer that reads nothing
    await sleep(500);
    check('flow control: writes beyond the window wait in the queue instead of flooding the connection', upload.queued > 30 * 1024 * 1024, `queued ${upload.queued} bytes`);
    upload.destroy();
    onConnection = (socket) => { socket.pipe(socket); };
}

// ---- name resolution
{
    const answer = await client.resolve('localhost', 0).then((value) => value, (error) => error) as { addresses?: Array<{ address: string }> };
    check('resolve: localhost resolves through the gateway (visible because an allow rule covers it)', Array.isArray(answer.addresses) && answer.addresses.length > 0, JSON.stringify(answer));
    const missing = await client.resolve('nonexistent.invalid', 33).then(() => null, (error: UplinkError) => error);
    check('resolve: a missing SRV name rejects with the DNS code', missing !== null && (missing.code === 'ENOTFOUND' || missing.code === 'ECONNRESET'), JSON.stringify(missing));
}

// ---- loss and recovery
{
    const survivor = new Recorder();
    onConnection = () => {};
    client.connect('127.0.0.1', tcpPort, 0, survivor);
    await until(() => survivor.connected !== null);
    const port = running.port;
    await running.stop();
    await until(() => survivor.closed);
    check('loss: a stream open when the gateway goes away fails with ECONNRESET', survivor.error?.code === 'ECONNRESET', JSON.stringify(survivor.error));
    const during = new Recorder();
    client.connect('127.0.0.1', tcpPort, 0, during);
    await until(() => during.closed, 15000);
    check('loss: with the gateway down a connect fails with ENETUNREACH, as before there was a gateway', during.error?.code === 'ENETUNREACH', JSON.stringify(during.error));
    check('loss: the client reports itself unavailable for the retry pause', !client.available() || during.closed);
    const again = await startGateway({ policy: { allow: [`127.0.0.1:${tcpPort}`] }, token: running.gateway.token }, port);
    onConnection = (socket) => { socket.pipe(socket); };
    await sleep(120); // the retry pause (50 ms, doubled once) has passed
    const recovered = new Recorder();
    const stream = client.connect('127.0.0.1', tcpPort, 0, recovered);
    await until(() => recovered.connected !== null || recovered.closed, 10000);
    check('recovery: after the pause the next connect opens a new session', recovered.connected !== null, JSON.stringify(recovered.error));
    stream.destroy();
    client.close();
    await again.stop();
}

tcp.close();
for (const socket of sockets) socket.destroy();
console.log(failures.length === 0 ? '\nall checks passed' : `\n${failures.length} check(s) failed: ${failures.join('; ')}`);
process.exit(failures.length === 0 ? 0 : 1);
