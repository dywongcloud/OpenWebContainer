/*
 * Live example: a guest HTTP server, a gateway-minted `<label>.localhost` URL, and a virtual NIC
 * bound as that hostname's proxy. Run from packages/core with
 *   ./node_modules/.bin/tsx ../../examples/virtual-nic/live-nic.mts
 * No token, environment value or secret is read or printed: createGateway mints its own token and
 * this example passes it straight to the container's uplink configuration.
 *
 * The last step is a browser tab opening the resolvable hostname. A browser cannot be driven from
 * this offline lane; the exact browser-side snippet is printed at the end. The host-side request
 * here uses the same resolvable Host name to witness the route, but it is NOT a browser witness.
 */
import http from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { OpenWebContainer } from '../../packages/core/src/index.ts';
import { createGateway } from '../../packages/gateway/src/server.ts';
import { createVirtualNic, lookupNicName, proxyNicFromExposed } from '../../packages/core/src/network/virtual/nic.ts';

const failures: string[] = [];
function check(name: string, ok: boolean, detail = ''): void {
    console.log(`CHECK ${ok ? 'PASS' : 'FAIL'} ${name}${detail === '' ? '' : ' -- ' + detail}`);
    if (!ok) failures.push(name);
}
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface Reply { status: number; body: string; }
function request(options: http.RequestOptions): Promise<Reply> {
    return new Promise<Reply>((resolve) => {
        let settled = false;
        const finish = (reply: Reply): void => { if (!settled) { settled = true; resolve(reply); } };
        const req = http.request(options, (res) => {
            let text = '';
            res.on('data', (chunk: Buffer) => { text += chunk.toString('utf8'); });
            res.on('end', () => finish({ status: res.statusCode ?? 0, body: text }));
            res.on('error', () => finish({ status: res.statusCode ?? 0, body: text }));
        });
        req.on('error', () => finish({ status: 0, body: '' }));
        req.setTimeout(10000, () => { req.destroy(); finish({ status: 0, body: '' }); });
        req.end();
    });
}

async function main(): Promise<void> {
    const gateway = createGateway({ log: () => {} });
    const web = http.createServer((req, res) => {
        if (!gateway.handleRequest(req, res)) { res.writeHead(404); res.end('not found'); }
    });
    web.on('upgrade', (req, socket, head) => {
        if (!gateway.handleUpgrade(req, socket, head)) socket.destroy();
    });
    web.listen(0, '127.0.0.1');
    await once(web, 'listening');
    const gatewayPort = (web.address() as AddressInfo).port;
    const out: string[] = [];
    const container = new OpenWebContainer({
        guestBudgetMs: 120000,
        uplink: { url: `ws://127.0.0.1:${gatewayPort}${gateway.path}`, token: gateway.token },
    });
    container.onOutput((chunk: string) => out.push(chunk));
    try {
        container.createDirectory('/app');
        container.writeFile('/app/server.js', `
const http = require('http');
http.createServer((q, r) => {
  r.writeHead(200, {'content-type': 'text/plain'});
  r.end('LIVE_NIC:' + q.url + ':' + (q.headers.host || ''));
}).listen(3100, () => console.log('GUEST_SERVER_READY'));
`);
        await container.spawn('node', ['/app/server.js']);
        const readyEnd = Date.now() + 30000;
        while (Date.now() < readyEnd && !out.join('').includes('GUEST_SERVER_READY')) await sleep(50);
        check('guest HTTP server is listening on container port 3100', out.join('').includes('GUEST_SERVER_READY'));

        const exposed = await container.expose(3100, 'http');
        check('EXPOSE returned a gateway-minted http URL', typeof exposed.url === 'string'
            && /^http:\/\/[a-z2-7]{16}\.localhost(:\d+)?\/$/.test(exposed.url ?? ''), String(exposed.url));

        const tab = createVirtualNic({ name: 'browser-tab', addresses: ['127.0.0.1'], aliases: ['tab'] });
        const nic = tab === undefined ? undefined : proxyNicFromExposed(tab, exposed);
        if (nic === undefined || exposed.url === null) throw new Error('the gateway answer could not bind a NIC');
        const attachment = container.networkManager.attachNic(nic);
        check('the NIC is attached to the container hub', attachment.attached === true
            && attachment.address === nic.addresses[0] && attachment.gatewayNames.length === 1, JSON.stringify(attachment));

        // Bounded offline derivation check: the resolvable hostname resolves on the NIC itself.
        const resolved = lookupNicName(nic, exposed.host);
        check('the minted hostname resolves on the NIC to its own address, port, targetPort and URL',
            resolved?.proxy === true && resolved.address === nic.addresses[0] && resolved.port === exposed.port
            && resolved.targetPort === 3100 && resolved.url === exposed.url, JSON.stringify(resolved));
        check('the NIC did not invent a local name for the gateway host',
            container.networkManager.network.resolveHost(exposed.host) === undefined
            && lookupNicName(nic, 'chosen-by-the-guest.localhost') === undefined);

        // Host-side request to the resolvable hostname: the route is live, but this is NOT a browser tab.
        const hostName = new URL(exposed.url).hostname;
        const reply = await request({
            host: '127.0.0.1', port: gatewayPort, path: '/ping', headers: { Host: `${hostName}:${gatewayPort}` },
        });
        check('a host-side HTTP request to the resolvable hostname reaches the guest server',
            reply.status === 200 && reply.body.startsWith('LIVE_NIC:/ping:') && reply.body.includes(hostName),
            `${reply.status} ${reply.body.slice(0, 160)}`);

        console.log('\nBROWSER TAB STEP (not run by this offline example):');
        console.log(`  1. Navigate a Chrome tab to ${exposed.url}`);
        console.log('     Chrome resolves <label>.localhost to the loopback, so the Host header is the minted name.');
        console.log('  2. In that tab\'s console (now the SAME origin as the exposure), run:');
        console.log(`     const url = ${JSON.stringify(exposed.url)};`);
        console.log('     const response = await fetch(new URL("/ping", url));');
        console.log('     console.log(response.status, await response.text());');
        console.log('  3. Expected: 200 and LIVE_NIC:/ping:<label>.localhost:<port>.');
        console.log('  A cross-origin fetch from http://localhost:5173 is not used: the gateway sets no CORS headers.');
        console.log('  The tab-side navigation is the real HTTP request to the resolvable hostname; Open DevTools > Network to see it.');
        console.log('  With --hold this example stays alive until Ctrl-C so the tab can make that request.');
        if (process.argv.includes('--hold')) {
            await new Promise<void>((resolve) => process.once('SIGINT', () => resolve()));
        }
    } finally {
        await container.dispose();
        await gateway.close();
        web.closeAllConnections();
        await new Promise<void>((resolve) => web.close(() => resolve()));
    }
}

main().then(() => {
    console.log(failures.length === 0 ? '\nall checks passed' : `\n${failures.length} check(s) failed: ${failures.join('; ')}`);
    process.exit(failures.length === 0 ? 0 : 1);
}).catch((error: unknown) => {
    console.log(`CHECK FAIL harness: no uncaught exception -- ${error instanceof Error ? error.message : String(error)}`);
    console.log(`\n${failures.length + 1} check(s) failed`);
    process.exit(1);
});
