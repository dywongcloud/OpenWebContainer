/*
 * Bounded offline checks of the http.fetch capability's streaming FETCH/FETCH_HEAD arm: one real
 * gateway, one real GatewayClient uplink, one loopback HTTP fixture, plus explicit fake uplinks for
 * the fallback and EACCES invariants. Every route decision is the same pure decideRoute as before.
 * The bearer token appears only in a header / WebSocket subprotocol, never in output or logs.
 */
import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import { createGateway } from '../../gateway/src/server.ts';
import { GatewayClient } from '../src/network/uplink/client.ts';
import { decideRoute, HTTP_CAPABILITIES } from '../src/process/executors/node/runtime/capabilities/http.ts';
import type { GatewayFetchConfig } from '../src/process/executors/node/runtime/capabilities/http.ts';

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

const BIG = Buffer.alloc(12 * 1024 * 1024, 0x63);
const local = http.createServer((req, res) => {
    const url = req.url ?? '/';
    if (url.startsWith('/big')) { res.writeHead(200, { 'content-type': 'application/octet-stream' }); res.end(BIG); return; }
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('error', () => {});
    req.on('end', () => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end(Buffer.concat(chunks).length > 0 ? Buffer.concat(chunks) : 'guest'); });
});
local.listen(0, '127.0.0.1');
await once(local, 'listening');
const localPort = (local.address() as net.AddressInfo).port;
const url = (path: string) => `http://127.0.0.1:${localPort}${path}`;

const events: Array<Record<string, unknown>> = [];
let endpointCalls = 0;
const gateway = createGateway({
    policy: { allow: ['127.0.0.1:*'] }, log: (event) => { events.push(event); },
    limits: { window: 4096, maxFrame: 4096, maxFetchBodyBytes: 1024 * 1024 },
});
const server = http.createServer((req, res) => {
    if (req.url?.endsWith('/fetch')) endpointCalls++;
    if (!gateway.handleRequest(req, res)) { res.writeHead(404); res.end(); }
});
server.on('upgrade', (req, socket, head) => { if (!gateway.handleUpgrade(req, socket, head)) socket.destroy(); });
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const gatewayPort = (server.address() as net.AddressInfo).port;
const config: GatewayFetchConfig = {
    gatewayFetchUrl: `http://127.0.0.1:${gatewayPort}${gateway.path}/fetch`,
    gatewayFetchToken: gateway.token,
};
const uplink = new GatewayClient({ url: `ws://127.0.0.1:${gatewayPort}${gateway.path}`, token: gateway.token, retryMs: 50 });

function context(services: unknown, env: Record<string, string> = { 'OWC_HTTP_ROUTE_RULES': '*=gateway' }): unknown {
    return { pid: 1, env: () => env, services };
}
function services(uplinkValue: unknown, configValue: GatewayFetchConfig | null): unknown {
    return { network: { getUplink: () => uplinkValue }, gatewayFetch: configValue };
}
function invoke(args: unknown, ctx: unknown): Promise<unknown> {
    return Promise.resolve((HTTP_CAPABILITIES['http.fetch'] as (a: unknown, c: unknown) => unknown)(args, ctx));
}
function codeOf(error: unknown): string {
    return (error as { code?: string } | null)?.code ?? '';
}

try {
    check('decideRoute: the pure decision is unchanged for an env browser rule',
        decideRoute({ url: url('/echo') }, { 'OWC_HTTP_ROUTE_RULES': '*=browser' }, config).reason === 'env-rule:browser');
    await uplink.resolve('127.0.0.1', 0);
    check('WELCOME: the live uplink session advertises the fetch feature', uplink.features().includes('fetch'));
    const live = services(uplink, config);
    const wire = await invoke({ url: url('/echo') }, context(live));
    const result = wire as { status: number; body: string; url: string };
    check('wire arm: the gateway answered 200 through FETCH/FETCH_HEAD', result.status === 200);
    check('wire arm: the response body is the exact base64 guest answer', result.body === Buffer.from('guest').toString('base64'));
    check('wire arm: the buffered POST endpoint was NOT used', endpointCalls === 0, `calls=${endpointCalls}`);
    check('wire arm: the fetch kernel logged a connect', events.some((event) => event.event === 'fetch-connect'));
    check('wire arm: no log field contains the bearer token', !JSON.stringify(events).includes(gateway.token));

    const requestBody = Buffer.alloc(64 * 1024, 0x64);
    const echoed = await invoke({ url: url('/echo'), method: 'POST', body: requestBody.toString('base64') }, context(live)) as { body: string };
    check('wire arm: a 64 KiB streaming request body is echoed byte-identically', echoed.body === requestBody.toString('base64'));

    const forced = await invoke({ url: url('/echo'), rejectUnauthorized: false },
        context(live, { 'OWC_HTTP_ROUTE_RULES': '*=browser' })) as { status: number };
    check('forced:tls-options stays a gateway decision and reaches the wire arm', forced.status === 200 && endpointCalls === 0,
        `status=${forced.status} endpointCalls=${endpointCalls}`);

    let wireError = '';
    try { await invoke({ url: 'http://169.254.169.254/' }, context(live)); } catch (error) { wireError = codeOf(error); }
    check('wire arm: a policy refusal arrives as EACCES', wireError === 'EACCES', wireError);
    let bigError = '';
    try { await invoke({ url: url('/big') }, context(live)); } catch (error) { bigError = codeOf(error); }
    check('wire arm: an answer over the fetch cap arrives as ENOBUFS', bigError === 'ENOBUFS', bigError);

    // fallback: a gateway without the fetch feature uses the UNCHANGED buffered POST arm
    const oldUplink = { features: () => ['tcp', 'dns', 'inbound'] };
    const before = endpointCalls;
    const fallback = await invoke({ url: url('/echo') }, context(services(oldUplink, config))) as { status: number; body: string };
    check('fallback: an old session uses the buffered POST endpoint exactly once', endpointCalls === before + 1, `delta=${endpointCalls - before}`);
    check('fallback: its answer has the same shape and bytes as the wire arm', fallback.status === 200
        && fallback.body === Buffer.from('guest').toString('base64'));

    let noConfig = '';
    try { await invoke({ url: url('/echo') }, context(services(uplink, null))); } catch (error) { noConfig = codeOf(error); }
    check('EACCES invariant: a gateway decision with no config is still EACCES', noConfig === 'EACCES', noConfig);
    check('EACCES invariant: the streaming uplink did not serve a no-config decision', endpointCalls === before + 1);
} finally {
    uplink.close();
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
