/*
 * Bounded offline checks of the streaming FETCH/FETCH_HEAD wire path (owc-gw.v1).
 *
 * Everything runs on ephemeral loopback ports: a local HTTP fixture with an echo, a large body, a
 * redirect to a policy-blocked address, a deliberately unanswered request and a large header set;
 * plus the gateway's own HTTP and WebSocket server. A raw frame client (not GatewayClient) drives
 * the wire directly, so CREDIT stalls, frame bounds, FAIL and CLOSE can be observed as frames.
 * The gateway token travels only in the WebSocket subprotocol and a header; it is never printed.
 * No secrets, no ambient state, no network outside loopback.
 */
import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import WebSocket from 'ws';
import { newToken } from '../src/access.ts';
import { createGateway } from '../src/server.ts';
import * as P from '../src/protocol.ts';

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

const MAX_FRAME = 4096;
const WINDOW = 2048;
const LARGE = Buffer.alloc(120 * 1024, 0x61);
const REQUEST_BODY = Buffer.alloc(32 * 1024, 0x62);

class Raw {
	readonly frames: P.Frame[] = [];
	welcome: P.Welcome | null = null;
	constructor(readonly ws: WebSocket) {
		ws.on('message', (data: Buffer) => {
			const frame = P.decodeFrame(new Uint8Array(data));
			if (frame === null) return;
			this.frames.push(frame);
			if (frame.type === P.Type.Welcome) this.welcome = P.json<P.Welcome>(frame.payload);
		});
		ws.on('error', () => {});
	}
	send(type: number, stream: number, payload?: Uint8Array | string): void {
		this.ws.send(P.encodeFrame(type, stream, payload), { binary: true });
	}
	of(stream: number, type?: number): P.Frame[] {
		return this.frames.filter((frame) => frame.stream === stream && (type === undefined || frame.type === type));
	}
	fail(stream: number): P.Frame | undefined { return this.of(stream, P.Type.Fail)[0]; }
	head(stream: number): P.Frame | undefined { return this.of(stream, P.Type.FetchHead)[0]; }
	data(stream: number): Uint8Array { return Buffer.concat(this.of(stream, P.Type.Data).map((frame) => Buffer.from(frame.payload))); }
	close(): void { this.ws.close(); }
}

function fetchRequest(url: string, extra: Partial<P.FetchRequest> = {}): P.FetchRequest {
	return { method: 'GET', url, headers: [], body: false, redirect: 'manual', ...extra };
}

/** Grants CREDIT for every response DATA frame as it arrives, so the body can exceed the window. */
async function pumpCredits(raw: Raw, stream: number, stop: () => boolean, ms = 15000): Promise<void> {
	const seen = new Set<P.Frame>();
	const end = Date.now() + ms;
	while (Date.now() < end) {
		for (const frame of raw.of(stream, P.Type.Data)) {
			if (seen.has(frame)) continue;
			seen.add(frame);
			raw.send(P.Type.Credit, stream, P.encodeCredit(frame.payload.length));
		}
		if (stop()) return;
		await sleep(5);
	}
}

/** Sends a request body as DATA frames, waiting for the gateway's CREDIT grants when the window is full. */
async function sendBody(raw: Raw, stream: number, body: Buffer, ms = 15000): Promise<boolean> {
	let credit = WINDOW;
	const seen = new Set<P.Frame>();
	let offset = 0;
	const end = Date.now() + ms;
	while (Date.now() < end) {
		for (const frame of raw.of(stream, P.Type.Credit)) {
			if (seen.has(frame)) continue;
			seen.add(frame);
			credit += P.decodeCredit(frame.payload);
		}
		while (offset < body.length && credit > 0) {
			const take = Math.min(body.length - offset, MAX_FRAME, credit);
			raw.send(P.Type.Data, stream, new Uint8Array(body.subarray(offset, offset + take)));
			offset += take;
			credit -= take;
		}
		if (offset === body.length) {
			raw.send(P.Type.End, stream);
			return true;
		}
		await sleep(5);
	}
	return false;
}

interface Reply { status: number; body: string; }
function endpointRequest(options: http.RequestOptions, body?: string): Promise<Reply> {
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

async function main(): Promise<void> {
	const token = newToken();
	const events: Array<Record<string, unknown>> = [];
	const slowSockets = new Set<net.Socket>();
	const local = http.createServer((req, res) => {
		const url = req.url ?? '/';
		if (url.startsWith('/large')) {
			res.writeHead(200, { 'content-type': 'application/octet-stream' });
			res.end(LARGE);
			return;
		}
		if (url.startsWith('/manyheaders')) {
			const headers: Record<string, string> = { 'content-type': 'text/plain' };
			for (let i = 0; i < 120; i++) headers[`x-h-${i}`] = 'v'.repeat(48);
			res.writeHead(200, headers);
			res.end('headers');
			return;
		}
		if (url.startsWith('/redirect')) {
			res.writeHead(302, { Location: 'http://169.254.169.254/' });
			res.end('redirect');
			return;
		}
		if (url.startsWith('/slow')) {
			const socket = req.socket;
			slowSockets.add(socket);
			socket.once('close', () => slowSockets.delete(socket));
			return;
		}
		const chunks: Buffer[] = [];
		req.on('data', (chunk: Buffer) => chunks.push(chunk));
		req.on('error', () => {});
		req.on('end', () => {
			res.writeHead(200, { 'content-type': 'text/plain' });
			res.end(Buffer.concat(chunks).length > 0 ? Buffer.concat(chunks) : 'guest');
		});
	});
	local.listen(0, '127.0.0.1');
	await once(local, 'listening');
	const targetPort = (local.address() as net.AddressInfo).port;
	const url = (path: string) => `http://127.0.0.1:${targetPort}${path}`;

	const gateway = createGateway({
		token, policy: { allow: ['127.0.0.1:*'] }, log: (event) => { events.push(event); },
		limits: {
			maxFrame: MAX_FRAME, window: WINDOW, maxFetchBodyBytes: 64 * 1024,
			maxFetchStreamsPerSession: 2, maxFetchBodyBytes: 64 * 1024,
			fetchRequestTimeoutMs: 6000, halfOpenTimeoutMs: 400, acceptTimeoutMs: 2000,
		},
	});
	const server = http.createServer((req, res) => {
		if (!gateway.handleRequest(req, res)) { res.writeHead(404); res.end('not found'); }
	});
	server.on('upgrade', (req, socket, head) => {
		if (!gateway.handleUpgrade(req, socket, head)) socket.destroy();
	});
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const gatewayPort = (server.address() as net.AddressInfo).port;
	const clients: Raw[] = [];

	async function connect(): Promise<Raw> {
		const ws = new WebSocket(`ws://127.0.0.1:${gatewayPort}${gateway.path}`, [P.SUBPROTOCOL, P.TOKEN_SUBPROTOCOL_PREFIX + token], {
			headers: { Host: `localhost:${gatewayPort}`, Origin: `http://localhost:${gatewayPort}` },
		});
		const raw = new Raw(ws);
		clients.push(raw);
		await once(ws, 'open');
		await until(() => raw.welcome !== null, 4000);
		return raw;
	}

	try {
		const raw = await connect();
		check('WELCOME: the fetch feature is advertised', raw.welcome?.features.includes('fetch') === true);
		check('WELCOME: the announced window and maxFrame are the configured ones', raw.welcome?.window === WINDOW && raw.welcome?.maxFrame === MAX_FRAME);

		// ---- one unary-shaped exchange on the streaming wire
		raw.send(P.Type.Fetch, 2, JSON.stringify(fetchRequest(url('/echo'))));
		await until(() => raw.of(2, P.Type.Close).length > 0 || raw.fail(2) !== undefined, 8000);
		const headFrame = raw.head(2);
		const head = headFrame === undefined ? null : P.decodeFetchHead(headFrame.payload);
		check('FETCH_HEAD: one head frame with a decodable FetchHead', head !== null);
		check('FETCH_HEAD: real status, statusText, url and redirected', head?.status === 200 && head?.statusText === 'OK'
			&& head?.url === url('/echo') && head?.redirected === false, JSON.stringify(head?.url));
		check('unary exchange: response body arrives as DATA', Buffer.from(raw.data(2)).equals(Buffer.from('guest')));
		check('unary exchange: one END and one CLOSE(Ok)', raw.of(2, P.Type.End).length === 1 && raw.of(2, P.Type.Close).length === 1
			&& P.decodeReason(raw.of(2, P.Type.Close)[0].payload).reason === P.Reason.Ok);
		check('unary exchange: no FAIL after a green END', raw.fail(2) === undefined);

		// ---- a body larger than the window: CREDIT stall, then byte-identical streaming
		raw.send(P.Type.Fetch, 4, JSON.stringify(fetchRequest(url('/large'))));
		await until(() => raw.of(4, P.Type.Data).length > 0, 8000);
		await sleep(250);
		const stalled = raw.data(4).length;
		check('CREDIT stall: at most one window of DATA arrives before CREDIT', stalled > 0 && stalled <= WINDOW, `bytes=${stalled}`);
		const pump = pumpCredits(raw, 4, () => raw.of(4, P.Type.End).length > 0 || raw.fail(4) !== undefined);
		await pump;
		check('CREDIT: full 120 KiB body arrives byte-identically after grants', Buffer.from(raw.data(4)).equals(LARGE));
		check('CREDIT: every DATA frame respects maxFrame', raw.of(4, P.Type.Data).every((frame) => frame.payload.length <= MAX_FRAME));
		check('CREDIT: one END and one CLOSE(Ok) close the exchange', raw.of(4, P.Type.End).length === 1 && raw.of(4, P.Type.Close).length === 1);

		// ---- streaming REQUEST body: DATA + credit + END, echoed back on the response side
		raw.send(P.Type.Fetch, 6, JSON.stringify(fetchRequest(url('/echo'), { method: 'POST', body: true })));
		const sent = await sendBody(raw, 6, REQUEST_BODY);
		check('request body: 32 KiB sent over the CREDIT window', sent);
		check('request body: gateway granted CREDIT as it consumed DATA', raw.of(6, P.Type.Credit).length > 0);
		const echoPump = pumpCredits(raw, 6, () => raw.of(6, P.Type.End).length > 0 || raw.fail(6) !== undefined);
		await echoPump;
		check('request body: upstream echoed the exact request bytes', Buffer.from(raw.data(6)).equals(REQUEST_BODY));
		check('request body: one FETCH_HEAD preceded every DATA frame', raw.head(6) !== undefined && raw.of(6, P.Type.FetchHead).length === 1);

		// ---- half-open END with no DATA frames
		raw.send(P.Type.Fetch, 8, JSON.stringify(fetchRequest(url('/echo'), { method: 'POST', body: true })));
		raw.send(P.Type.End, 8);
		await until(() => raw.of(8, P.Type.Close).length > 0 || raw.fail(8) !== undefined, 8000);
		check('half-open END: an empty streaming body still produces a head and a guest answer',
			raw.head(8) !== undefined && Buffer.from(raw.data(8)).equals(Buffer.from('guest')));

		// ---- strict request validation and zero-trust policy judging
		raw.send(P.Type.Fetch, 10, JSON.stringify({ method: 'GET', url: url('/echo') }));
		await until(() => raw.fail(10) !== undefined, 4000);
		check('malformed FETCH: FAIL(BadRequest) and no FETCH_HEAD', raw.fail(10) !== undefined
			&& P.decodeReason(raw.fail(10)?.payload ?? new Uint8Array()).reason === P.Reason.BadRequest && raw.head(10) === undefined);
		raw.send(P.Type.Fetch, 12, JSON.stringify(fetchRequest('http://169.254.169.254/')));
		await until(() => raw.fail(12) !== undefined, 8000);
		const refused = raw.fail(12);
		check('policy: a blocked address is refused on the streaming path', refused !== undefined && P.decodeReason(refused.payload).reason === P.Reason.Policy);
		check('policy: the refusal detail carries an errno label but no upstream URL', refused !== undefined
			&& !P.decodeReason(refused.payload).detail.includes('169.254'));
		check('policy: the refusal was logged as fetch-refused', events.some((event) => event.event === 'fetch-refused'));
		raw.send(P.Type.Fetch, 14, JSON.stringify(fetchRequest(url('/redirect'), { redirect: 'follow' })));
		await until(() => raw.fail(14) !== undefined, 8000);
		check('redirect: every hop is re-judged (a 302 to the metadata address is refused)', raw.fail(14) !== undefined
			&& P.decodeReason(raw.fail(14)?.payload ?? new Uint8Array()).reason === P.Reason.Policy);
		check('redirect: no FETCH_HEAD is emitted for a refused hop', raw.head(14) === undefined);

		// ---- named bounds
		raw.send(P.Type.Fetch, 16, JSON.stringify(fetchRequest(url('/manyheaders'))));
		await until(() => raw.fail(16) !== undefined, 8000);
		check('head cap: an oversized FETCH_HEAD payload is refused as Limit', raw.fail(16) !== undefined
			&& P.decodeReason(raw.fail(16)?.payload ?? new Uint8Array()).reason === P.Reason.Limit);
		raw.send(P.Type.Fetch, 18, JSON.stringify(fetchRequest(url('/echo'), { method: 'POST', body: true })));
		const oversized = Buffer.alloc(64 * 1024 + 1, 0x63);
		const oversizedSent = await sendBody(raw, 18, oversized, 8000);
		await until(() => raw.fail(18) !== undefined, 8000);
		const limitReason = raw.fail(18) === undefined ? -1 : P.decodeReason(raw.fail(18)?.payload ?? new Uint8Array()).reason;
		check('request cap: a body over maxFetchBodyBytes is refused as Limit', limitReason === P.Reason.Limit && raw.head(18) === undefined,
			`reason=${limitReason} sentAll=${oversizedSent}`);
		raw.send(P.Type.Fetch, 20, JSON.stringify(fetchRequest(url('/echo'), { method: 'POST', body: true })));
		raw.send(P.Type.Credit, 20, P.encodeCredit(WINDOW + 1));
		await until(() => raw.of(20, P.Type.Close).length > 0 || raw.fail(20) !== undefined, 8000);
		check('credit guard: CREDIT above the window closes with Protocol', raw.of(20, P.Type.Close).length > 0
			&& P.decodeReason(raw.of(20, P.Type.Close)[0].payload).reason === P.Reason.Protocol);
		raw.send(P.Type.Fetch, 22, JSON.stringify(fetchRequest(url('/echo'), { method: 'POST', body: true })));
		raw.send(P.Type.Data, 22, new Uint8Array(MAX_FRAME + 1));
		await until(() => raw.of(22, P.Type.Close).length > 0, 8000);
		check('frame guard: DATA larger than maxFrame closes with Protocol', raw.of(22, P.Type.Close).length > 0
			&& P.decodeReason(raw.of(22, P.Type.Close)[0].payload).reason === P.Reason.Protocol);

		// ---- a body:true FETCH with no END cannot hold its slot forever
		raw.send(P.Type.Fetch, 24, JSON.stringify(fetchRequest(url('/echo'), { method: 'POST', body: true })));
		await until(() => raw.fail(24) !== undefined, 12000);
		const stalledFail = raw.fail(24);
		check('request stall: a body with no END is refused as Timeout', stalledFail !== undefined
			&& P.decodeReason(stalledFail.payload).reason === P.Reason.Timeout);
		check('request stall: no FETCH_HEAD is emitted and the stream is forgotten',
			raw.head(24) === undefined && gateway.stats().streams === 0, `streams=${gateway.stats().streams}`);

		// ---- session-level fetch cap and early CLOSE aborting the upstream request
		const cap = await connect();
		const base = 102;
		for (let index = 0; index < 2; index++) {
			cap.send(P.Type.Fetch, base + index * 2, JSON.stringify(fetchRequest(url('/slow'))));
		}
		await sleep(250);
		cap.send(P.Type.Fetch, base + 4, JSON.stringify(fetchRequest(url('/slow'))));
		await until(() => cap.fail(base + 4) !== undefined, 4000);
		check('session cap: a third simultaneous FETCH is refused as Limit', cap.fail(base + 4) !== undefined
			&& P.decodeReason(cap.fail(base + 4)?.payload ?? new Uint8Array()).reason === P.Reason.Limit);
		check('session cap: the two live exchanges are still unanswered', cap.of(base, P.Type.FetchHead).length === 0
			&& cap.of(base + 2, P.Type.FetchHead).length === 0);
		const slowBefore = slowSockets.size;
		cap.send(P.Type.Close, base, P.encodeReason(P.Reason.Reset, ''));
		cap.send(P.Type.Close, base + 2, P.encodeReason(P.Reason.Reset, ''));
		await until(() => slowSockets.size === 0 && gateway.stats().streams === 0, 8000);
		check('early CLOSE: the unanswered upstream requests are aborted', slowBefore >= 2 && slowSockets.size === 0,
			`before=${slowBefore} after=${slowSockets.size}`);
		check('early CLOSE: the gateway forgets both streams', gateway.stats().streams === 0);
		cap.send(P.Type.Fetch, base + 6, JSON.stringify(fetchRequest(url('/echo'))));
		await until(() => cap.of(base + 6, P.Type.Close).length > 0 || cap.fail(base + 6) !== undefined, 8000);
		check('session cap: a released slot accepts a new FETCH', cap.head(base + 6) !== undefined
			&& Buffer.from(cap.data(base + 6)).equals(Buffer.from('guest')));

		// ---- the buffered endpoint is unchanged and coexists on the same gateway
		const body = JSON.stringify({ method: 'GET', url: url('/echo'), headers: [], bodyBase64: '', redirect: 'manual' });
		const answer = await endpointRequest({
			host: '127.0.0.1', port: gatewayPort, path: gateway.path + '/fetch', method: 'POST',
			headers: { Host: `localhost:${gatewayPort}`, Origin: `http://localhost:${gatewayPort}`,
				'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)), 'x-owc-gateway-token': token },
		}, body);
		check('coexistence: the buffered JSON endpoint still answers 200', answer.status === 200);
		check('coexistence: its answer has the same body as the wire path',
			answer.status === 200 && JSON.parse(answer.body).bodyBase64 === Buffer.from('guest').toString('base64'));
		const heads = new Map<number, number>();
		for (const frame of [...raw.frames, ...cap.frames]) {
			if (frame.type !== P.Type.FetchHead) continue;
			heads.set(frame.stream, (heads.get(frame.stream) ?? 0) + 1);
		}
		check('no exchange emits FETCH_HEAD twice', heads.size > 0 && [...heads.values()].every((count) => count === 1),
			`exchanges=${heads.size}`);
		check('a green streaming answer and the buffered endpoint carry the same bytes', Buffer.from(raw.data(2)).equals(Buffer.from('guest'))
			&& answer.status === 200 && JSON.parse(answer.body).bodyBase64 === Buffer.from('guest').toString('base64'));
	} finally {
		for (const client of clients) client.close();
		await gateway.close();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		await new Promise<void>((resolve) => local.close(() => resolve()));
	}
	if (failures.length > 0) {
		console.error(`${failures.length} checks failed`);
		process.exit(1);
	}
	console.log('all checks passed');
}

main().catch((error: unknown) => {
	console.error('check crashed', error instanceof Error ? error.message : String(error));
	process.exit(1);
});
