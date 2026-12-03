/*
 * Checks of the gateway's buffered fetch kernel and its JSON endpoint. Everything runs on ephemeral loopback ports: a local HTTP
 * server with no CORS headers, gzip bytes, two Set-Cookie headers and a redirect to the metadata address; plus the gateway's own
 * HTTP server. The gateway token is passed only in a header and is never printed.
 */
import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import { gzipSync } from 'node:zlib';
import { newToken } from '../src/access.ts';
import { executeFetch, type FetchDeps } from '../src/fetch.ts';
import { Policy } from '../src/policy.ts';
import * as P from '../src/protocol.ts';
import { createGateway } from '../src/server.ts';

const failures: string[] = [];
function check(name: string, ok: boolean, detail = ''): void {
	console.log(`CHECK ${ok ? 'PASS' : 'FAIL'} ${name}${detail === '' ? '' : ' -- ' + detail}`);
	if (!ok) failures.push(name);
}

interface Reply { status: number; body: string; headers: http.IncomingHttpHeaders; }
function request(options: http.RequestOptions, body?: string): Promise<Reply> {
	return new Promise<Reply>((resolve) => {
		let settled = false;
		const finish = (reply: Reply): void => { if (!settled) { settled = true; resolve(reply); } };
		const req = http.request(options, (res) => {
			let text = '';
			res.on('data', (chunk: Buffer) => { text += chunk.toString('utf8'); });
			res.on('end', () => finish({ status: res.statusCode ?? 0, body: text, headers: res.headers }));
			res.on('error', () => finish({ status: res.statusCode ?? 0, body: text, headers: res.headers }));
		});
		req.on('error', () => finish({ status: 0, body: '', headers: {} }));
		req.setTimeout(15000, () => { req.destroy(); finish({ status: 0, body: '', headers: {} }); });
		req.end(body);
	});
}

function directDeps(events: Array<Record<string, unknown>>): FetchDeps {
	return {
		policy: new Policy({ allow: ['127.0.0.1:*'] }),
		resolveForConnect: async (host: string) => {
			const bare = host.replace(/^\[|\]$/g, '');
			const family = net.isIP(bare);
			if (family !== 0) return [{ address: bare, family: family === 6 ? 6 : 4 }];
			return [{ address: '127.0.0.1', family: 4 }];
		},
		limits: { maxFrame: 65536, connectTimeoutMs: 10_000 },
		log: (event) => { events.push(event); },
	};
}

function fetchRequest(url: string, body: Uint8Array, redirect: 'manual' | 'follow' = 'manual'): P.FetchRequest {
	return { method: body.length > 0 ? 'POST' : 'GET', url, headers: [['content-type', 'text/plain']], body: body.length > 0, redirect };
}

function codeOf(error: unknown): string {
	return (error as { code?: string } | null)?.code ?? '';
}

async function main(): Promise<void> {
	const token = newToken();
	const events: Array<Record<string, unknown>> = [];
	const gzipBytes = gzipSync(Buffer.from('compressed payload'));
	const local = http.createServer((req, res) => {
		const url = req.url ?? '/';
		if (url.startsWith('/gzip')) {
			res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Encoding': 'gzip' });
			res.end(gzipBytes);
			return;
		}
		if (url.startsWith('/cookies')) {
			res.writeHead(200, { 'Content-Type': 'text/plain', 'Set-Cookie': ['a=1', 'b=2'] });
			res.end('cookies');
			return;
		}
		if (url.startsWith('/redirect')) {
			res.writeHead(302, { Location: 'http://169.254.169.254/' });
			res.end('redirect');
			return;
		}
		const chunks: Buffer[] = [];
		req.on('data', (chunk: Buffer) => chunks.push(chunk));
		req.on('error', () => {});
		req.on('end', () => {
			res.writeHead(200, { 'Content-Type': 'text/plain' });
			res.end(Buffer.concat(chunks));
		});
	});
	local.listen(0, '127.0.0.1');
	await once(local, 'listening');
	const localPort = (local.address() as net.AddressInfo).port;

	const gateway = createGateway({ token, policy: { allow: ['127.0.0.1:*'] }, log: (event) => { events.push(event); } });
	const server = http.createServer((req, res) => {
		if (!gateway.handleRequest(req, res)) { res.writeHead(404); res.end('not found'); }
	});
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const gatewayPort = (server.address() as net.AddressInfo).port;
	const localUrl = (path: string) => `http://127.0.0.1:${localPort}${path}`;
	const endpointBody = (url: string, body: Uint8Array, extra: Record<string, unknown> = {}): string => JSON.stringify({
		method: body.length > 0 ? 'POST' : 'GET', url, headers: [['content-type', 'text/plain']],
		bodyBase64: Buffer.from(body).toString('base64'), redirect: 'manual', ...extra,
	});

	try {
		// ---- the kernel, directly: no endpoint, no token, no CORS
		const directEvents: Array<Record<string, unknown>> = [];
		const deps = directDeps(directEvents);
		const hello = Buffer.from('hello round trip');
		const echo = await executeFetch(deps, fetchRequest(localUrl('/echo'), new Uint8Array(hello)), new Uint8Array(hello));
		check('kernel: request body round trip', Buffer.from(echo.body).equals(hello));
		check('kernel: real status and statusText', echo.head.status === 200 && echo.head.statusText === 'OK');
		check('kernel: no CORS header is invented', !echo.head.headers.some(([name]) => name === 'access-control-allow-origin'));
		const gzip = await executeFetch(deps, fetchRequest(localUrl('/gzip'), new Uint8Array(0)), new Uint8Array(0));
		check('kernel: gzip bytes are preserved', Buffer.from(gzip.body).equals(gzipBytes));
		check('kernel: content-encoding survives', gzip.head.headers.some(([name, value]) => name === 'content-encoding' && value === 'gzip'));
		const cookies = await executeFetch(deps, fetchRequest(localUrl('/cookies'), new Uint8Array(0)), new Uint8Array(0));
		const setCookies = cookies.head.headers.filter(([name]) => name === 'set-cookie');
		check('kernel: both Set-Cookie headers stay separate pairs', setCookies.length === 2 && setCookies[0][1] === 'a=1' && setCookies[1][1] === 'b=2');
		const manual = await executeFetch(deps, fetchRequest(localUrl('/redirect'), new Uint8Array(0), 'manual'), new Uint8Array(0));
		check('kernel: redirect manual returns the real 3xx', manual.head.status === 302 && manual.head.headers.some(([name, value]) => name === 'location' && value === 'http://169.254.169.254/'));

		// ---- policy judges EVERY redirect hop, before any socket is opened for the refused hop
		let refused = '';
		try {
			await executeFetch(deps, fetchRequest(localUrl('/redirect'), new Uint8Array(0), 'follow'), new Uint8Array(0));
		} catch (error) {
			refused = codeOf(error);
		}
		const metadataConnects = directEvents.filter((event) => event.event === 'fetch-connect' && event.address === '169.254.169.254').length;
		const localConnects = directEvents.filter((event) => event.event === 'fetch-connect' && event.address === '127.0.0.1').length;
		check('kernel: a 302 to 169.254.169.254 is refused', refused === 'EPOLICY', refused);
		check('kernel: ZERO connects to the metadata address', metadataConnects === 0 && localConnects > 0, `metadata=${metadataConnects} local=${localConnects}`);
		let numeric = '';
		try {
			await executeFetch(deps, fetchRequest(`http://2130706433:${localPort}/`, new Uint8Array(0)), new Uint8Array(0));
		} catch (error) {
			numeric = codeOf(error);
		}
		check('kernel: a numeric-spelling host is refused', numeric === 'EPOLICY', numeric);
		const deniedPortConnects = directEvents.filter((event) => event.event === 'fetch-connect').length;
		let deniedPort = '';
		try {
			await executeFetch(deps, fetchRequest(`http://127.0.0.1:25/`, new Uint8Array(0)), new Uint8Array(0));
		} catch (error) {
			deniedPort = codeOf(error);
		}
		check('kernel: a denied port is refused before connecting', deniedPort === 'EPOLICY' && directEvents.filter((event) => event.event === 'fetch-connect').length === deniedPortConnects);

		// ---- the buffered JSON endpoint: Host, bearer header, method and bounded JSON
		const endpoint = (body: string, headers: Record<string, string>): Promise<Reply> => request({
			host: '127.0.0.1', port: gatewayPort, path: gateway.path + '/fetch', method: 'POST',
			headers: { Host: `localhost:${gatewayPort}`, 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body)), 'x-owc-gateway-token': token, ...headers },
		}, body);
		const override = (headers: Record<string, string>, body = '{}', method = 'POST'): Promise<Reply> => request({
			host: '127.0.0.1', port: gatewayPort, path: gateway.path + '/fetch', method,
			headers: { Host: `localhost:${gatewayPort}`, 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body)), ...headers },
		}, body);
		const wrong = await override({ 'x-owc-gateway-token': 'not-the-token' });
		check('endpoint: a wrong bearer header is 401', wrong.status === 401, String(wrong.status));
		const missing = await override({});
		check('endpoint: a missing bearer header is 401', missing.status === 401, String(missing.status));
		const get = await override({ 'x-owc-gateway-token': token }, '{}', 'GET');
		check('endpoint: a non-POST method is 405', get.status === 405, String(get.status));
		const badHost = await request({
			host: '127.0.0.1', port: gatewayPort, path: gateway.path + '/fetch', method: 'POST',
			headers: { Host: `unknown.localhost:${gatewayPort}`, 'Content-Type': 'application/json', 'Content-Length': '2', 'x-owc-gateway-token': token },
		}, '{}');
		check('endpoint: a .localhost Host is 421', badHost.status === 421, String(badHost.status));
		const foreignHost = await request({
			host: '127.0.0.1', port: gatewayPort, path: gateway.path + '/fetch', method: 'POST',
			headers: { Host: `rebind.example:${gatewayPort}`, 'Content-Type': 'application/json', 'Content-Length': '2', 'x-owc-gateway-token': token },
		}, '{}');
		check('endpoint: a foreign Host is 421', foreignHost.status === 421, String(foreignHost.status));
		const huge = await endpoint('x'.repeat(16 * 1024 * 1024 + 1), {});
		check('endpoint: JSON over 16 MiB is 413', huge.status === 413, String(huge.status));

		const roundTrip = await endpoint(endpointBody(localUrl('/echo'), new Uint8Array(hello)), {});
		let answer: { status?: number; bodyBase64?: string; headers?: Array<[string, string]>; url?: string } = {};
		try { answer = JSON.parse(roundTrip.body) as typeof answer; } catch { /* malformed JSON is a failed check below */ }
		check('endpoint: buffered POST round trip is 200', roundTrip.status === 200 && answer.status === 200, String(roundTrip.status));
		check('endpoint: bodyBase64 is exact', answer.bodyBase64 === hello.toString('base64'));
		check('endpoint: the final url is reported', answer.url === localUrl('/echo'));
		check('endpoint: no-store and no CORS headers', roundTrip.headers['cache-control'] === 'no-store' && roundTrip.headers['access-control-allow-origin'] === undefined);
		const gzipReply = await endpoint(endpointBody(localUrl('/gzip'), new Uint8Array(0), { method: 'GET' }), {});
		let gzipAnswer: { bodyBase64?: string; headers?: Array<[string, string]> } = {};
		try { gzipAnswer = JSON.parse(gzipReply.body) as typeof gzipAnswer; } catch { /* malformed JSON is a failed check below */ }
		check('endpoint: gzip bytes are preserved', gzipAnswer.bodyBase64 === gzipBytes.toString('base64'));
		check('endpoint: content-encoding header pair survives', (gzipAnswer.headers ?? []).some(([name, value]) => name === 'content-encoding' && value === 'gzip'));
		const cookieReply = await endpoint(endpointBody(localUrl('/cookies'), new Uint8Array(0), { method: 'GET' }), {});
		let cookieAnswer: { headers?: Array<[string, string]> } = {};
		try { cookieAnswer = JSON.parse(cookieReply.body) as typeof cookieAnswer; } catch { /* malformed JSON is a failed check below */ }
		const pairs = (cookieAnswer.headers ?? []).filter(([name]) => name === 'set-cookie');
		check('endpoint: two Set-Cookie pairs survive', pairs.length === 2 && pairs[0][1] === 'a=1' && pairs[1][1] === 'b=2');
		const info = await request({ host: '127.0.0.1', port: gatewayPort, path: gateway.path + '/info', headers: { Host: `localhost:${gatewayPort}` } });
		check('endpoint: /info still serves the control route', info.status === 200 && info.body.includes(token));

		const before = events.filter((event) => event.event === 'fetch-connect' && event.address === '169.254.169.254').length;
		const followed = await endpoint(endpointBody(localUrl('/redirect'), new Uint8Array(0), { method: 'GET', redirect: 'follow' }), {});
		const after = events.filter((event) => event.event === 'fetch-connect' && event.address === '169.254.169.254').length;
		check('endpoint: following a refused redirect is 403', followed.status === 403, String(followed.status));
		check('endpoint: ZERO connects to the metadata address', before === 0 && after === 0, `${before} -> ${after}`);
		check('endpoint: no token appears in any log event', !events.some((event) => JSON.stringify(event).includes(token)));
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
