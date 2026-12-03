/*
 * Bounded regressions for the second verification swarm's fetch-kernel findings:
 * F2-1 (a DNS lookup whose caller gives up must release its Gate slot),
 * F2-2 (the JSON answer must never exceed the shared cap) and
 * F2-3 (a request body of exactly MAX_FETCH_BODY_BYTES must be accepted).
 * No token, credential or environment value is printed.
 */
import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import { newToken } from '../src/access.ts';
import { createGateway } from '../src/server.ts';
import * as P from '../src/protocol.ts';
import { HTTP_CAPABILITIES } from '../../core/src/process/executors/node/runtime/capabilities/http.ts';

const failures: string[] = [];
function check(name: string, ok: boolean, detail = ''): void {
	console.log(`CHECK ${ok ? 'PASS' : 'FAIL'} ${name}${detail === '' ? '' : ' -- ' + detail}`);
	if (!ok) failures.push(name);
}
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface Reply { status: number; body: string; }
function request(options: http.RequestOptions, body?: string): Promise<Reply> {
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
		req.setTimeout(15000, () => { req.destroy(); finish({ status: 0, body: '' }); });
		req.end(body);
	});
}

/** Never answers for slow.*; answers instantly for fast.*. */
function hookLookup(host: string, options: { all: boolean }): Promise<Array<{ address: string; family: number }>> {
	if (host.startsWith('slow')) return new Promise<never>(() => {});
	void options;
	return Promise.resolve([{ address: '127.0.0.1', family: 4 }]);
}

const token = newToken();
const big = Buffer.alloc(P.MAX_FETCH_BODY_BYTES, 0x61);
const local = http.createServer((req, res) => {
	const url = req.url ?? '/';
	if (url.startsWith('/big')) { res.writeHead(200, { 'content-type': 'application/octet-stream' }); res.end(big); return; }
	res.writeHead(200, { 'content-type': 'text/plain' }); res.end('OK');
});
local.listen(0, '127.0.0.1');
await once(local, 'listening');
const localPort = (local.address() as net.AddressInfo).port;

const gateway = createGateway({
	token, log: () => {}, policy: { allow: ['127.0.0.1:*'] },
	limits: { maxLookupsRunning: 2, maxLookupsWaiting: 8, maxLookupsPerSession: 8, resolveTimeoutMs: 200 },
	hooks: { lookup: hookLookup as unknown as typeof import('node:dns').promises.lookup },
});
const server = http.createServer((req, res) => {
	if (!gateway.handleRequest(req, res)) { res.writeHead(404); res.end('not found'); }
});
server.on('upgrade', (req, socket, head) => { if (!gateway.handleUpgrade(req, socket, head)) socket.destroy(); });
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const gatewayPort = (server.address() as net.AddressInfo).port;

function endpoint(url: string, extra: Record<string, unknown> = {}): Promise<Reply> {
	const body = JSON.stringify({ method: 'GET', url, headers: [], bodyBase64: '', redirect: 'manual', ...extra });
	return request({
		host: '127.0.0.1', port: gatewayPort, path: gateway.path + '/fetch', method: 'POST',
		headers: {
			Host: `localhost:${gatewayPort}`, Origin: `http://localhost:${gatewayPort}`,
			'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)),
			'x-owc-gateway-token': token,
		},
	}, body);
}

async function main(): Promise<void> {
	try {
		// ---- F2-1: four timed-out DNS lookups must not pin every Gate slot
		const slowResults = await Promise.all([0, 1, 2, 3].map((i) => endpoint(`http://slow${i}.example:${localPort}/`, { timeoutMs: 150 })));
		check('F2-1: four hanging DNS lookups all answer 504', slowResults.every((r) => r.status === 504), slowResults.map((r) => r.status).join(','));
		const fast = await endpoint(`http://fast.example:${localPort}/`, { timeoutMs: 2000 });
		check('F2-1: a fresh lookup is served after the timed-out ones', fast.status === 200, String(fast.status));

		// ---- F2-1: client disconnects must also release the slot
		const abortBodies = [0, 1].map((i) => JSON.stringify({ method: 'GET', url: `http://slow-abort${i}.example:${localPort}/`, headers: [], bodyBase64: '', redirect: 'manual', timeoutMs: 5000 }));
		await Promise.all(abortBodies.map((body) => new Promise<void>((resolve) => {
			const req = http.request({
				host: '127.0.0.1', port: gatewayPort, path: gateway.path + '/fetch', method: 'POST',
				headers: {
					Host: `localhost:${gatewayPort}`, Origin: `http://localhost:${gatewayPort}`,
					'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)),
					'x-owc-gateway-token': token,
				},
			}, (res) => res.resume());
			req.on('error', () => {});
			req.end(body);
			setTimeout(() => { req.destroy(); resolve(); }, 80);
		})));
		await sleep(300);
		const afterAbort = await endpoint(`http://fast-abort.example:${localPort}/`, { timeoutMs: 2000 });
		check('F2-1: a fresh lookup is served after client disconnects', afterAbort.status === 200, String(afterAbort.status));

		// ---- F2-2: an oversized expanded URL is refused, and a legal answer fits the cap
		const oversizeUrl = `http://127.0.0.1:${localPort}/big?x=${' '.repeat(600000)}&y=1`;
		const oversize = await endpoint(oversizeUrl, { timeoutMs: 2000 });
		check('F2-2: an expanded URL over the cap is refused before any connect', oversize.status === 400, String(oversize.status));
		const nearBound = `http://127.0.0.1:${localPort}/big?x=${' '.repeat(120000)}`;
		const bound = await endpoint(nearBound, { timeoutMs: 2000 });
		check('F2-2: a legal answer is at most P.MAX_FETCH_JSON_BYTES', bound.status === 200 && Buffer.byteLength(bound.body, 'utf8') <= P.MAX_FETCH_JSON_BYTES,
			`status=${bound.status} bytes=${Buffer.byteLength(bound.body, 'utf8')} cap=${P.MAX_FETCH_JSON_BYTES}`);

		// ---- F2-3: base64 of exactly MAX_FETCH_BODY_BYTES is accepted by the guest capability
		const originalFetch = globalThis.fetch;
		let sentBytes = 0;
		const config = { gatewayFetchUrl: 'http://127.0.0.1:1/__owc/gateway/fetch', gatewayFetchToken: 'A'.repeat(22) };
		const context = {
			pid: 1,
			env: () => ({ OWC_HTTP_ROUTE_RULES: 'example.com=gateway' }),
			services: { gatewayFetch: config },
		} as unknown as Parameters<typeof HTTP_CAPABILITIES['http.fetch']>[1];
		const answer = JSON.stringify({ status: 200, statusText: 'OK', headers: [], bodyBase64: '', url: 'http://example.com/' });
		globalThis.fetch = (async (_input: unknown, init: { body: Uint8Array }) => {
			sentBytes = init.body.byteLength;
			const bytes = new TextEncoder().encode(answer);
			return {
				status: 200, ok: true,
				headers: { get: () => null },
				body: null,
				arrayBuffer: async () => bytes.buffer,
			} as unknown as Response;
		}) as typeof fetch;
		let capError = '';
		try {
			await HTTP_CAPABILITIES['http.fetch']({
				url: 'http://example.com/', method: 'POST', headers: { cookie: 'a=1' },
				body: big.toString('base64'),
			}, context);
		} catch (error) {
			capError = (error as { code?: string }).code ?? 'unknown';
		} finally {
			globalThis.fetch = originalFetch;
		}
		check('F2-3: a request body of exactly the raw cap is accepted', capError === '' && sentBytes > P.MAX_FETCH_BODY_BYTES, `error=${capError} sent=${sentBytes}`);
	} finally {
		await gateway.close();
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		local.closeAllConnections();
		await new Promise<void>((resolve) => local.close(() => resolve()));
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
