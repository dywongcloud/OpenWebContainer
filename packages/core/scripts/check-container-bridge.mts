/*
 * Full-container witness: a JIT-imported OpenWebContainer starts a real guest HTTP server,
 * container.expose(port, 'http') asks a real gateway for a host name, and a host-side HTTP request
 * through that name reaches the guest. Then the gateway process is replaced with a NEW token and
 * container.configureGateway() reconnects without recreating the container (T3). Every step is
 * bounded; no token, env value or secret is printed.
 */
import http from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { OpenWebContainer } from '../src/index.ts';
import { createGateway, type Gateway } from '../../gateway/src/server.ts';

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

class GatewayHost {
	gateway: Gateway;
	readonly server: http.Server;
	port = 0;
	private constructor(gateway: Gateway, server: http.Server) { this.gateway = gateway; this.server = server; }
	static async start(token: string): Promise<GatewayHost> {
		const gateway = createGateway({ token, log: () => {} });
		const server = http.createServer((req, res) => {
			if (!gateway.handleRequest(req, res)) { res.writeHead(404); res.end('not found'); }
		});
		server.on('upgrade', (req, socket, head) => {
			if (!gateway.handleUpgrade(req, socket, head)) socket.destroy();
		});
		server.listen(0, '127.0.0.1');
		await once(server, 'listening');
		const host = new GatewayHost(gateway, server);
		host.port = (server.address() as AddressInfo).port;
		return host;
	}
	async stop(): Promise<void> {
		await this.gateway.close();
		this.server.closeAllConnections();
		await new Promise<void>((resolve) => this.server.close(() => resolve()));
	}
}

async function main(): Promise<void> {
	const tokenA = 'abcdefghijklmnopqrstuvwxyz012345';
	const tokenB = 'zyxwvutsrqponmlkjihgfedcba987654';
	let host = await GatewayHost.start(tokenA);
	const out: string[] = [];
	const container = new OpenWebContainer({
		guestBudgetMs: 120000,
		uplink: { url: `ws://127.0.0.1:${host.port}${host.gateway.path}`, token: tokenA },
	});
	container.onOutput((chunk: string) => out.push(chunk));
	try {
		container.createDirectory('/t');
		container.writeFile('/t/server.js', `
const http = require('http');
http.createServer((q, r) => { r.writeHead(200, {'content-type':'text/plain'}); r.end('BRIDGE_FROM_GUEST:' + (q.headers.host || '')); })
  .listen(3100, () => console.log('GUEST_SERVER_READY'));
`);
		await container.spawn('node', ['/t/server.js']);
		const end = Date.now() + 30000;
		while (Date.now() < end && !out.join('').includes('GUEST_SERVER_READY')) await sleep(50);
		check('full container: the guest HTTP server started', out.join('').includes('GUEST_SERVER_READY'));

		const exposed = await container.expose(3100, 'http');
		check('full container: EXPOSE returned a gateway-minted http URL', typeof exposed.url === 'string'
			&& /^http:\/\/[a-z2-7]{16}\.localhost(:\d+)?\/$/.test(exposed.url ?? ''), String(exposed.url));
		const label = new URL(exposed.url as string).hostname;
		const reply = await request({ host: '127.0.0.1', port: host.port, path: '/from-host', headers: { Host: `${label}:${host.port}` } });
		check('full container: a host-side request reaches the guest server', reply.status === 200
			&& reply.body.startsWith('BRIDGE_FROM_GUEST:'), `${reply.status} ${reply.body.slice(0, 120)}`);
		check('full container: the guest sees the exposure Host name', reply.body.includes(label), reply.body.slice(0, 160));
		const control = await request({ host: '127.0.0.1', port: host.port, path: host.gateway.path + '/info', headers: { Host: `${label}:${host.port}` } });
		check('full container: control routes stay refused on the exposure Host', control.status === 421, String(control.status));

		// ---- T3: replace the gateway with one that has a NEW token, keep the SAME container
		await host.stop();
		host = await GatewayHost.start(tokenB);
		container.configureGateway({
			uplink: { url: `ws://127.0.0.1:${host.port}${host.gateway.path}`, token: tokenB },
			gatewayFetch: null,
		});
		/* The next re-EXPOSE is the witness: it can only succeed if the changed token reached Uplink.reconfigure. */
		const reconnectedEnd = Date.now() + 20000;
		let rebuilt: { url: string | null } | null = null;
		while (Date.now() < reconnectedEnd && rebuilt === null) {
			try { rebuilt = await container.expose(3100, 'http'); } catch { await sleep(200); }
		}
		check('T3: the same container re-EXPOSEs after the gateway restart', rebuilt !== null && typeof rebuilt.url === 'string', String(rebuilt?.url));
		if (rebuilt !== null && typeof rebuilt.url === 'string') {
			const label2 = new URL(rebuilt.url).hostname;
			const after = await request({ host: '127.0.0.1', port: host.port, path: '/after-restart', headers: { Host: `${label2}:${host.port}` } });
			check('T3: a host request reaches the guest through the NEW token', after.status === 200
				&& after.body.startsWith('BRIDGE_FROM_GUEST:'), `${after.status} ${after.body.slice(0, 120)}`);
		}
	} finally {
		await container.dispose();
		await host.stop();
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
