/*
 * Wire-level checks of the gateway server: a real http server, real WebSocket handshakes, a real TCP server behind it.
 * `pnpm check:gateway` runs this after check-gateway.mts (exits 1 when a check fails).
 */
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import WebSocket from 'ws';
import { createGateway, type Gateway, type GatewayOptions } from '../src/server.ts';
import * as P from '../src/protocol.ts';

const failures: string[] = [];
function check(name: string, ok: boolean, detail = ''): void {
	console.log(`CHECK ${ok ? 'PASS' : 'FAIL'} ${name}${detail === '' ? '' : ' -- ' + detail}`);
	if (!ok) failures.push(name);
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- a TCP server for the gateway to reach, and the gateway on an http server like the playground's
const connections: net.Socket[] = [];
let onConnection: (socket: net.Socket) => void = (socket) => { socket.pipe(socket); };
const tcp = net.createServer((socket) => { connections.push(socket); socket.on('error', () => {}); onConnection(socket); });
tcp.listen(0, '127.0.0.1');
await once(tcp, 'listening');
const tcpPort = (tcp.address() as net.AddressInfo).port;

interface Running { gateway: Gateway; server: http.Server; port: number; close(): Promise<void> }
async function start(options: GatewayOptions = {}): Promise<Running> {
	const gateway = createGateway(options);
	const server = http.createServer((request, response) => {
		if (!gateway.handleRequest(request, response)) { response.writeHead(404); response.end('not found'); }
	});
	server.on('upgrade', (request, socket, head) => {
		if (!gateway.handleUpgrade(request, socket, head)) { socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); socket.destroy(); }
	});
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const port = (server.address() as net.AddressInfo).port;
	return { gateway, server, port, close: async () => { await gateway.close(); server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); } };
}

class Client {
	readonly frames: P.Frame[] = [];
	welcome: P.Welcome | null = null;
	closedCode: number | null = null;
	private constructor(readonly ws: WebSocket) {
		ws.on('message', (data: Buffer) => {
			const frame = P.decodeFrame(new Uint8Array(data));
			if (frame === null) return;
			if (frame.type === P.Type.Welcome) this.welcome = P.json<P.Welcome>(frame.payload);
			this.frames.push(frame);
		});
		ws.on('close', (code: number) => { this.closedCode = code; });
	}
	/** Opens a session, or reports the HTTP status the handshake was refused with. */
	static async open(running: Running, options: { host?: string; origin?: string | null; token?: string | null; protocols?: string[]; path?: string } = {}): Promise<Client | number> {
		const headers: Record<string, string> = { Host: options.host ?? `localhost:${running.port}` };
		if (options.origin !== null) headers.Origin = options.origin ?? `http://localhost:${running.port}`;
		const protocols = options.protocols ?? [P.SUBPROTOCOL, P.TOKEN_SUBPROTOCOL_PREFIX + (options.token === null ? '' : options.token ?? running.gateway.token)];
		const ws = new WebSocket(`ws://127.0.0.1:${running.port}${options.path ?? running.gateway.path}`, protocols, { headers });
		const client = new Client(ws); // listening from the start: the server's WELCOME can arrive in the same tick as the upgrade
		const outcome = await new Promise<'open' | number>((resolve) => {
			ws.once('open', () => resolve('open'));
			ws.once('unexpected-response', (_request, response) => { resolve(response.statusCode ?? 0); response.resume(); });
			ws.once('error', () => resolve(0));
		});
		if (outcome !== 'open') return outcome;
		await client.until(() => client.welcome !== null, 2000);
		return client;
	}
	send(type: number, stream: number, payload?: Uint8Array | string): void { this.ws.send(P.encodeFrame(type, stream, payload), { binary: true }); }
	async until(predicate: () => boolean, ms = 3000): Promise<boolean> {
		const end = Date.now() + ms;
		while (Date.now() < end) { if (predicate()) return true; await sleep(5); }
		return predicate();
	}
	of(stream: number, type?: number): P.Frame[] { return this.frames.filter((frame) => frame.stream === stream && (type === undefined || frame.type === type)); }
	bytes(stream: number): number { return this.of(stream, P.Type.Data).reduce((sum, frame) => sum + frame.payload.length, 0); }
	close(): void { this.ws.close(); }
}
const asClient = (value: Client | number): Client => { if (typeof value === 'number') throw new Error('handshake refused with ' + value); return value; };

const allowLocal: GatewayOptions = { policy: { allow: [`127.0.0.1:${tcpPort}`] } };

// ---- handshake
{
	const running = await start(allowLocal);
	const good = await Client.open(running);
	check('handshake: a page on its own origin with the token gets a session', typeof good !== 'number');
	if (typeof good !== 'number') {
		check('handshake: WELCOME announces the window and the frame size', good.welcome?.window === 256 * 1024 && good.welcome?.maxFrame === 65536, JSON.stringify(good.welcome));
		check('handshake: WELCOME reveals neither the allow rules nor how many there are', !JSON.stringify(good.welcome).includes(String(tcpPort)) && !('allowRules' in (good.welcome?.policy ?? {})), JSON.stringify(good.welcome?.policy));
		good.close();
	}
	check('handshake: a cross-site Origin is refused (403)', (await Client.open(running, { origin: 'https://evil.example' })) === 403);
	check('handshake: the origin "null" is refused (403)', (await Client.open(running, { origin: 'null' })) === 403);
	check('handshake: another port of the same host is another origin (403)', (await Client.open(running, { origin: 'http://localhost:1' })) === 403);
	check('handshake: a rebinding Host name is refused (421)', (await Client.open(running, { host: `rebind.evil.example:${running.port}`, origin: `http://rebind.evil.example:${running.port}` })) === 421);
	check('handshake: a wrong token is refused (401)', (await Client.open(running, { token: 'x'.repeat(43) })) === 401);
	check('handshake: a missing token is refused (401)', (await Client.open(running, { protocols: [P.SUBPROTOCOL] })) === 401);
	check('handshake: a missing subprotocol is refused (400)', (await Client.open(running, { protocols: [P.TOKEN_SUBPROTOCOL_PREFIX + running.gateway.token] })) === 400);
	const noOrigin = await Client.open(running, { origin: null });
	check('handshake: a command-line client without an Origin and with the token gets a session', typeof noOrigin !== 'number');
	if (typeof noOrigin !== 'number') noOrigin.close();
	check('handshake: another path is not the gateway\'s (404 from the host server)', (await Client.open(running, { path: '/other' })) === 404);
	// info endpoint
	const info = async (headers: Record<string, string>, method = 'GET') => {
		const response = await fetch(`http://127.0.0.1:${running.port}${running.gateway.path}/info`, { method, headers: { Host: `localhost:${running.port}`, ...headers } as never });
		return { status: response.status, body: await response.text(), cache: response.headers.get('cache-control'), cors: response.headers.get('access-control-allow-origin') };
	};
	const infoOk = await info({});
	check('info: the page gets the token, uncached and without CORS headers', infoOk.status === 200 && infoOk.body.includes(running.gateway.token) && infoOk.cache === 'no-store' && infoOk.cors === null, `${infoOk.status} ${infoOk.cache} ${infoOk.cors}`);
	const infoCross = await info({ Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' });
	check('info: a cross-site page is refused and never sees the token', infoCross.status === 403 && !infoCross.body.includes(running.gateway.token), String(infoCross.status));
	const infoPost = await info({}, 'POST');
	check('info: only GET', infoPost.status === 405 && !infoPost.body.includes(running.gateway.token), String(infoPost.status));
	await running.close();
}

// ---- policy at the wire
{
	const running = await start();
	const client = asClient(await Client.open(running));
	const refused = async (stream: number, host: string, port: number): Promise<{ type: number; reason: number; detail: string } | null> => {
		client.send(P.Type.Connect, stream, P.encodeConnect(host, port));
		await client.until(() => client.of(stream).length > 0);
		const frame = client.of(stream)[0];
		return frame === undefined ? null : { type: frame.type, ...P.decodeReason(frame.payload) };
	};
	const loopback = await refused(2, '127.0.0.1', tcpPort);
	check('policy: loopback is refused by default (FAIL, reason Policy)', loopback?.type === P.Type.Fail && loopback.reason === P.Reason.Policy, JSON.stringify(loopback));
	const metadata = await refused(4, '169.254.169.254', 80);
	check('policy: the metadata address is refused', metadata?.type === P.Type.Fail && metadata.reason === P.Reason.Policy, JSON.stringify(metadata));
	const mapped = await refused(6, '::ffff:127.0.0.1', tcpPort);
	check('policy: IPv4-mapped loopback is refused', mapped?.type === P.Type.Fail && mapped.reason === P.Reason.Policy, JSON.stringify(mapped));
	const named = await refused(8, 'localhost', tcpPort);
	check('policy: a name that resolves to loopback is refused', named?.type === P.Type.Fail && named.reason === P.Reason.Policy, JSON.stringify(named));
	const mail = await refused(10, '93.184.216.34', 25);
	check('policy: port 25 is refused before anything is resolved or dialled', mail?.type === P.Type.Fail && mail.reason === P.Reason.Policy, JSON.stringify(mail));
	const odd = await refused(12, 'bad host', 80);
	check('policy: a malformed host is a bad request', odd?.type === P.Type.Fail && odd.reason === P.Reason.BadRequest, JSON.stringify(odd));
	const parity = await refused(3, 'example.com', 80);
	check('protocol: a client stream with an odd id is a violation', parity?.type === P.Type.Close && parity.reason === P.Reason.Protocol, JSON.stringify(parity));
	client.send(P.Type.Resolve, 16, P.encodeResolve(12, '1.0.0.10.in-addr.arpa'));
	await client.until(() => client.of(16).length > 0);
	const ptr = client.of(16)[0];
	check('policy: a PTR query (a reverse lookup of the operator\'s network) is refused as unsupported', ptr?.type === P.Type.Fail && P.decodeReason(ptr.payload).reason === P.Reason.Unsupported, ptr === undefined ? 'none' : JSON.stringify(P.decodeReason(ptr.payload)));
	client.send(P.Type.Resolve, 14, P.encodeResolve(0, 'localhost'));
	await client.until(() => client.of(14).length > 0);
	const hidden = client.of(14)[0];
	check('policy: DNS answers do not reveal loopback addresses the policy would not let a connect reach', hidden?.type === P.Type.Resolved && P.json<{ addresses: unknown[] }>(hidden.payload).addresses.length === 0, hidden === undefined ? 'no answer' : P.text(hidden.payload));
	client.close();
	await running.close();
}

// ---- a connection that is allowed: data both ways, half-close, close
{
	const running = await start({ policy: { allow: [`127.0.0.1:${tcpPort}`, `host.docker.internal:${tcpPort}`], aliases: { 'host.docker.internal': '127.0.0.1' } } });
	const client = asClient(await Client.open(running));
	client.send(P.Type.Connect, 2, P.encodeConnect('127.0.0.1', tcpPort));
	await client.until(() => client.of(2, P.Type.Connected).length > 0);
	const connected = client.of(2, P.Type.Connected)[0];
	const info = connected === undefined ? null : P.json<P.Connected>(connected.payload);
	check('connect: CONNECTED names the real peer', info?.remoteAddress === '127.0.0.1' && info.remotePort === tcpPort && info.family === 4, JSON.stringify(info));
	client.send(P.Type.Data, 2, new TextEncoder().encode('hello gateway'));
	await client.until(() => client.bytes(2) >= 13);
	check('connect: bytes sent come back from the echo server', client.of(2, P.Type.Data).map((frame) => P.text(frame.payload)).join('') === 'hello gateway');
	client.send(P.Type.End, 2);
	await client.until(() => client.of(2, P.Type.End).length > 0 || client.of(2, P.Type.Close).length > 0);
	check('connect: the client\'s END reaches the server, which ends too, and the stream then closes', (await client.until(() => client.of(2, P.Type.Close).length > 0)) && P.decodeReason(client.of(2, P.Type.Close)[0].payload).reason === P.Reason.Ok);

	// an alias reaches the host's loopback only with its rule
	client.send(P.Type.Connect, 4, P.encodeConnect('host.docker.internal', tcpPort));
	check('alias: host.docker.internal reaches the host loopback when a rule allows it', await client.until(() => client.of(4, P.Type.Connected).length > 0));
	client.send(P.Type.Close, 4, P.encodeReason(P.Reason.Voluntary));
	// the server closes its side: the remote end sees EOF
	onConnection = (socket) => { socket.end('bye'); };
	client.send(P.Type.Connect, 6, P.encodeConnect('127.0.0.1', tcpPort));
	await client.until(() => client.of(6, P.Type.End).length > 0);
	client.send(P.Type.End, 6);
	await client.until(() => client.of(6, P.Type.Close).length > 0);
	check('close: a server that sends and closes gives DATA, END and (once the client ends too) CLOSE, in that order', (() => {
		const kinds = client.of(6).map((frame) => frame.type);
		return kinds.join() === [P.Type.Connected, P.Type.Data, P.Type.End, P.Type.Close].join();
	})(), client.of(6).map((frame) => frame.type.toString(16)).join());
	onConnection = (socket) => { socket.pipe(socket); };
	client.close();
	await running.close();
}

// ---- refused and unreachable destinations map to their reasons
{
	const running = await start({ policy: { allow: ['127.0.0.1:*'] } });
	const client = asClient(await Client.open(running));
	const closed = net.createServer();
	closed.listen(0, '127.0.0.1');
	await once(closed, 'listening');
	const deadPort = (closed.address() as net.AddressInfo).port;
	closed.close();
	await once(closed, 'close');
	client.send(P.Type.Connect, 2, P.encodeConnect('127.0.0.1', deadPort));
	await client.until(() => client.of(2).length > 0);
	const refused = client.of(2)[0];
	check('connect: a closed port is FAIL with reason Refused', refused?.type === P.Type.Fail && P.decodeReason(refused.payload).reason === P.Reason.Refused, refused === undefined ? 'none' : JSON.stringify(P.decodeReason(refused.payload)));
	client.send(P.Type.Connect, 4, P.encodeConnect('nonexistent.invalid', 80));
	await client.until(() => client.of(4).length > 0, 8000);
	const missing = client.of(4)[0];
	check('connect: a name that does not exist is FAIL with reason NotFound', missing?.type === P.Type.Fail && P.decodeReason(missing.payload).reason === P.Reason.NotFound, missing === undefined ? 'none' : JSON.stringify(P.decodeReason(missing.payload)));
	client.close();
	await running.close();
}

// ---- flow control
{
	const running = await start(allowLocal);
	const client = asClient(await Client.open(running));
	const window = client.welcome?.window ?? 0;
	const total = 6 * 1024 * 1024;
	onConnection = (socket) => { socket.write(Buffer.alloc(total, 7)); };
	client.send(P.Type.Connect, 2, P.encodeConnect('127.0.0.1', tcpPort));
	await client.until(() => client.of(2, P.Type.Connected).length > 0);
	await sleep(400);
	check('flow control: with no credit given back the server stops after one window', client.bytes(2) === window, `${client.bytes(2)} of window ${window}`);
	let credited = 0;
	let maxInFlight = 0;
	const end = Date.now() + 20000;
	while (client.bytes(2) < total && Date.now() < end) {
		const received = client.bytes(2);
		maxInFlight = Math.max(maxInFlight, received - credited);
		if (received > credited) { client.send(P.Type.Credit, 2, P.encodeCredit(received - credited)); credited = received; }
		await sleep(2);
	}
	check('flow control: crediting what was read delivers all 6 MiB', client.bytes(2) === total, String(client.bytes(2)));
	check('flow control: never more than one window in flight', maxInFlight <= window, `${maxInFlight} <= ${window}`);
	client.send(P.Type.Close, 2, P.encodeReason(P.Reason.Voluntary));

	// client to server: the server grants credit as it flushes
	let received = 0;
	onConnection = (socket) => { socket.on('data', (chunk) => { received += chunk.length; }); };
	client.send(P.Type.Connect, 4, P.encodeConnect('127.0.0.1', tcpPort));
	await client.until(() => client.of(4, P.Type.Connected).length > 0);
	const upload = 3 * 1024 * 1024;
	let sent = 0;
	let allowed = window;
	let credits = 0;
	const chunk = new Uint8Array(32 * 1024).fill(9);
	const uploadEnd = Date.now() + 20000;
	while (sent < upload && Date.now() < uploadEnd) {
		const granted = client.of(4, P.Type.Credit).reduce((sum, frame) => sum + P.decodeCredit(frame.payload), 0);
		allowed = window + granted;
		credits = granted;
		if (sent + chunk.length <= allowed) { client.send(P.Type.Data, 4, chunk); sent += chunk.length; } else await sleep(2);
	}
	await client.until(() => received >= sent, 5000);
	check('flow control: 3 MiB uploaded under the server\'s credits arrives whole', sent === upload && received === upload, `sent ${sent} received ${received} credits ${credits}`);
	// a client that ignores the window is cut off
	onConnection = (socket) => { socket.pause(); };
	client.send(P.Type.Connect, 6, P.encodeConnect('127.0.0.1', tcpPort));
	await client.until(() => client.of(6, P.Type.Connected).length > 0);
	// the peer reads nothing, so after the kernel's socket buffers are full the gateway holds unflushed bytes: 24 MiB outruns buffers plus one window
	for (let index = 0; index < 768; index++) client.send(P.Type.Data, 6, new Uint8Array(32 * 1024));
	await client.until(() => client.of(6, P.Type.Close).length > 0, 10000);
	const cut = client.of(6, P.Type.Close)[0];
	check('flow control: more than a window of unacknowledged data closes the stream as a protocol violation', cut !== undefined && P.decodeReason(cut.payload).reason === P.Reason.Protocol, cut === undefined ? 'no close' : JSON.stringify(P.decodeReason(cut.payload)));
	onConnection = (socket) => { socket.pipe(socket); };
	client.close();
	await running.close();
}

// ---- limits
{
	const running = await start({ policy: { allow: ['127.0.0.1:*'] }, limits: { maxStreamsPerSession: 2, connectsPerSecond: 3, maxSessions: 1 } });
	const client = asClient(await Client.open(running));
	check('limits: a second session beyond maxSessions is refused (503)', (await Client.open(running)) === 503);
	client.send(P.Type.Connect, 2, P.encodeConnect('127.0.0.1', tcpPort));
	client.send(P.Type.Connect, 4, P.encodeConnect('127.0.0.1', tcpPort));
	client.send(P.Type.Connect, 6, P.encodeConnect('127.0.0.1', tcpPort));
	await client.until(() => client.of(6).length > 0);
	const third = client.of(6)[0];
	check('limits: a third stream beyond maxStreamsPerSession is FAIL with reason Limit', third?.type === P.Type.Fail && P.decodeReason(third.payload).reason === P.Reason.Limit, third === undefined ? 'none' : JSON.stringify(P.decodeReason(third.payload)));
	client.close();
	await running.close();
	const burst = await start({ policy: { allow: ['127.0.0.1:*'] }, limits: { connectsPerSecond: 2, connectBurst: 2 } });
	const rapid = asClient(await Client.open(burst));
	for (let index = 1; index <= 6; index++) rapid.send(P.Type.Connect, index * 2, P.encodeConnect('127.0.0.1', tcpPort));
	await sleep(300);
	const limited = [2, 4, 6, 8, 10, 12].filter((stream) => rapid.of(stream, P.Type.Fail).some((frame) => P.decodeReason(frame.payload).reason === P.Reason.Limit)).length;
	check('limits: connects beyond the per-second budget are refused with reason Limit', limited >= 3, `${limited} of 6 refused`);
	rapid.close();
	await burst.close();
}

// ---- caps on upstream sockets and the credit invariant
{
	const running = await start({ policy: { allow: ['127.0.0.1:*'] }, limits: { maxUpstreamSockets: 2, maxPerDestination: 2 } });
	const client = asClient(await Client.open(running));
	for (const stream of [2, 4, 6]) client.send(P.Type.Connect, stream, P.encodeConnect('127.0.0.1', tcpPort));
	await client.until(() => client.of(6).length > 0 && client.of(2).length > 0 && client.of(4).length > 0);
	const third = client.of(6)[0];
	check('limits: a connection beyond maxUpstreamSockets is FAIL with reason Limit', third?.type === P.Type.Fail && P.decodeReason(third.payload).reason === P.Reason.Limit, third === undefined ? 'none' : JSON.stringify(P.decodeReason(third.payload)));
	client.send(P.Type.Close, 2, P.encodeReason(P.Reason.Voluntary));
	await sleep(100);
	client.send(P.Type.Connect, 8, P.encodeConnect('127.0.0.1', tcpPort));
	check('limits: closing a connection gives its slot back', await client.until(() => client.of(8, P.Type.Connected).length > 0));
	// credit the server never sent cannot be granted back: the window is the most there can be
	client.send(P.Type.Credit, 8, P.encodeCredit(1 << 20));
	await client.until(() => client.of(8, P.Type.Close).length > 0);
	const over = client.of(8, P.Type.Close)[0];
	check('flow control: credit above the window is a protocol violation', over !== undefined && P.decodeReason(over.payload).reason === P.Reason.Protocol, over === undefined ? 'no close' : JSON.stringify(P.decodeReason(over.payload)));
	client.close();
	await running.close();
	const perDestination = await start({ policy: { allow: ['127.0.0.1:*'] }, limits: { maxPerDestination: 1 } });
	const second = asClient(await Client.open(perDestination));
	second.send(P.Type.Connect, 2, P.encodeConnect('127.0.0.1', tcpPort));
	second.send(P.Type.Connect, 4, P.encodeConnect('127.0.0.1', tcpPort));
	await second.until(() => second.of(4).length > 0 && second.of(2).length > 0);
	const refusedSecond = [second.of(2)[0], second.of(4)[0]].filter((frame) => frame?.type === P.Type.Fail && P.decodeReason(frame.payload).reason === P.Reason.Limit).length;
	check('limits: a second connection to the same destination beyond maxPerDestination is refused', refusedSecond === 1, `${refusedSecond} refused`);
	second.close();
	await perDestination.close();
}

// ---- defects an attack found: crash on an odd request target, a download's tail, a close that outruns a write, lookups beyond four
{
	const running = await start({ policy: { allow: ['127.0.0.1:*', 'localhost:*'] } });
	const raw = (head: string): Promise<string> => new Promise((resolve) => {
		const socket = net.connect(running.port, '127.0.0.1', () => socket.write(head));
		let got = '';
		socket.on('data', (chunk) => { got += chunk; });
		socket.on('close', () => resolve(got));
		socket.on('error', () => resolve(got));
		setTimeout(() => socket.destroy(), 1500);
	});
	const a = await raw('GET // HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
	const b = await raw('GET // HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n');
	const c = await raw(`GET //?x=1#y HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`);
	check('a request target of // does not crash the server (it is not the gateway\'s: 404) and the server still answers', /404/.test(a) && /404/.test(b) && /404/.test(c) && (await Client.open(running)) instanceof Client);

	// the tail of a download: the upstream sends 3 MiB and closes at once; the client reads slowly; every byte comes, then END, then CLOSE
	const total = 3 * 1024 * 1024;
	onConnection = (socket) => { socket.end(Buffer.alloc(total, 4)); };
	const client = asClient(await Client.open(running));
	client.send(P.Type.Connect, 2, P.encodeConnect('127.0.0.1', tcpPort));
	await client.until(() => client.of(2, P.Type.Connected).length > 0);
	await sleep(300);
	check('download tail: while the client does not read, the stream is not closed over queued data', client.of(2, P.Type.Close).length === 0 && client.bytes(2) <= (client.welcome?.window ?? 0));
	let credited = 0;
	const deadline = Date.now() + 20000;
	while (client.of(2, P.Type.Close).length === 0 && Date.now() < deadline) {
		const received = client.bytes(2);
		if (received > credited) { client.send(P.Type.Credit, 2, P.encodeCredit(received - credited)); credited = received; }
		await sleep(2);
	}
	/* the connection is half-open until the client ends its side too (as any TCP connection is): the client does, and then it closes */
	client.send(P.Type.End, 2);
	await client.until(() => client.of(2, P.Type.Close).length > 0, 5000);
	const kinds = client.of(2).map((frame) => frame.type);
	check('download tail: all 3 MiB arrive, then END, then (once the client ends too) CLOSE: nothing is cut off', client.bytes(2) === total && kinds[kinds.length - 2] === P.Type.End && kinds[kinds.length - 1] === P.Type.Close, `${client.bytes(2)} of ${total} bytes; last frames ${kinds.slice(-3).map((kind) => kind.toString(16)).join(',')}`);

	// a client that writes and closes: what it wrote reaches the server
	let uploaded = 0;
	let uploadEnded = false;
	onConnection = (socket) => { socket.on('data', (d) => { uploaded += d.length; }); socket.on('end', () => { uploadEnded = true; }); };
	client.send(P.Type.Connect, 4, P.encodeConnect('127.0.0.1', tcpPort));
	await client.until(() => client.of(4, P.Type.Connected).length > 0);
	for (let index = 0; index < 8; index++) client.send(P.Type.Data, 4, new Uint8Array(32 * 1024).fill(1));
	client.send(P.Type.Close, 4, P.encodeReason(P.Reason.Voluntary));
	await client.until(() => uploadEnded, 5000);
	check('graceful close: a voluntary CLOSE sent right after writes still delivers them, then ends', uploaded === 8 * 32 * 1024 && uploadEnded, `${uploaded} bytes, ended ${uploadEnded}`);
	client.send(P.Type.Connect, 6, P.encodeConnect('127.0.0.1', tcpPort));
	await client.until(() => client.of(6, P.Type.Connected).length > 0);
	const before = connections.length;
	client.send(P.Type.Close, 6, P.encodeReason(P.Reason.Reset));
	await sleep(200);
	check('a reset CLOSE destroys the upstream socket at once', connections.slice(Math.max(0, before - 1)).every((socket) => socket.destroyed || socket.readableEnded || socket.writableEnded) );

	// lookups: two dozen at once all get an answer (they wait their turn behind four running; none is refused as "too many"); past the
	// per-session cap of 32 outstanding the rest are refused with reason Limit
	for (let index = 0; index < 24; index++) client.send(P.Type.Resolve, 100 + index * 2, P.encodeResolve(0, 'localhost'));
	await client.until(() => Array.from({ length: 24 }, (_, index) => client.of(100 + index * 2).length).every((count) => count > 0), 8000);
	const answers = Array.from({ length: 24 }, (_, index) => client.of(100 + index * 2)[0]);
	check('lookups: 24 concurrent queries are all answered (none refused with Limit)', answers.every((frame) => frame?.type === P.Type.Resolved), answers.filter((frame) => frame?.type !== P.Type.Resolved).map((frame) => JSON.stringify(P.decodeReason(frame.payload))).join(' ') || 'all answered');
	for (let index = 0; index < 40; index++) client.send(P.Type.Resolve, 1000 + index * 2, P.encodeResolve(0, 'localhost'));
	await client.until(() => Array.from({ length: 40 }, (_, index) => client.of(1000 + index * 2).length).every((count) => count > 0), 8000);
	const burst = Array.from({ length: 40 }, (_, index) => client.of(1000 + index * 2)[0]);
	check('lookups: past 32 outstanding queries in one session the rest are refused with reason Limit, the others answered', burst.some((frame) => frame.type === P.Type.Fail && P.decodeReason(frame.payload).reason === P.Reason.Limit) && burst.filter((frame) => frame.type === P.Type.Resolved).length >= 30, `${burst.filter((frame) => frame.type === P.Type.Resolved).length} answered`);
	client.send(P.Type.Resolve, 300, P.encodeResolve(0, 'bad\u0000name.example.com'));
	client.send(P.Type.Resolve, 302, P.encodeResolve(0, 'two words'));
	client.send(P.Type.Resolve, 304, P.encodeResolve(33, '_mongodb._tcp.nonexistent.invalid'));
	await client.until(() => [300, 302, 304].every((stream) => client.of(stream).length > 0), 8000);
	check('lookups: a name with a NUL byte or a space is a bad request', [300, 302].every((stream) => client.of(stream)[0]?.type === P.Type.Fail && P.decodeReason(client.of(stream)[0].payload).reason === P.Reason.BadRequest));
	check('lookups: an SRV-style name with underscores is accepted as a query', client.of(304)[0]?.type === P.Type.Fail && P.decodeReason(client.of(304)[0].payload).detail.startsWith('E'), JSON.stringify(P.decodeReason(client.of(304)[0].payload)));
	// legacy spellings of an address are not names: a resolver would turn 2130706433 into 127.0.0.1 behind the policy's back
	let spelling = 400;
	for (const host of ['2130706433', '0x7f.1', '127.1', '0177.0.0.1', '017700000001']) {
		spelling += 2;
		client.send(P.Type.Connect, spelling, P.encodeConnect(host, tcpPort));
		client.send(P.Type.Resolve, spelling + 100, P.encodeResolve(0, host));
	}
	await client.until(() => [402, 404, 406, 408, 410].every((stream) => client.of(stream).length > 0 && client.of(stream + 100).length > 0), 5000);
	check('legacy numeric spellings of an address are refused as hosts (CONNECT) and as names (RESOLVE)', [402, 404, 406, 408, 410].every((stream) => client.of(stream)[0]?.type === P.Type.Fail && P.decodeReason(client.of(stream)[0].payload).reason === P.Reason.BadRequest && client.of(stream + 100)[0]?.type === P.Type.Fail && P.decodeReason(client.of(stream + 100)[0].payload).reason === P.Reason.BadRequest));
	onConnection = (socket) => { socket.pipe(socket); };
	client.close();
	await running.close();
}

// ---- follow-ups from the second audit: sockets that linger, a dual-stack name, a line of slow lookups, half-close
{
	// a peer that never closes its own side: the gateway ends its socket and destroys it after a few seconds; until then it counts against the caps
	const halfOpen = net.createServer({ allowHalfOpen: true }, (socket) => { socket.on('error', () => {}); socket.resume(); });
	halfOpen.listen(0, '127.0.0.1');
	await once(halfOpen, 'listening');
	const halfOpenPort = (halfOpen.address() as net.AddressInfo).port;
	const running = await start({ policy: { allow: ['127.0.0.1:*'] }, limits: { maxUpstreamSockets: 20, maxPerDestination: 20, connectsPerSecond: 1000, connectBurst: 1000 } });
	const client = asClient(await Client.open(running));
	let peak = 0;
	let refused = 0;
	for (let index = 1; index <= 50; index++) {
		const stream = index * 2;
		client.send(P.Type.Connect, stream, P.encodeConnect('127.0.0.1', halfOpenPort));
		await client.until(() => client.of(stream).length > 0, 3000);
		const first = client.of(stream)[0];
		if (first?.type === P.Type.Connected) client.send(P.Type.Close, stream, P.encodeReason(P.Reason.Voluntary));
		else if (first?.type === P.Type.Fail && P.decodeReason(first.payload).reason === P.Reason.Limit) refused++;
		peak = Math.max(peak, running.gateway.stats().upstream);
	}
	check('graceful close: sockets still closing count against the cap (peak at most 20); beyond it connects are refused with Limit', peak <= 20 && refused > 0, `peak ${peak}, refused ${refused}`);
	await sleep(3600);
	check('graceful close: a peer that never closes its side is destroyed after a few seconds and the slots are free again', running.gateway.stats().upstream === 0, `${running.gateway.stats().upstream} still counted`);
	client.close();
	await running.close();
	halfOpen.close();
}
{
	// a name whose first address is dead (broken IPv6 is the usual case) and whose second works: the second is tried 250 ms later, not after 10 s
	const running = await start({
		policy: { allow: ['127.0.0.1:*', '127.0.0.2:*'] },
		hooks: {
			lookup: (async () => [{ address: '127.0.0.2', family: 4 }, { address: '127.0.0.1', family: 4 }]) as never,
			connect: (options: net.NetConnectOpts) => ((options as net.TcpNetConnectOpts).host === '127.0.0.2' ? new net.Socket() : net.connect(options)),
		},
	});
	const client = asClient(await Client.open(running));
	const started = Date.now();
	client.send(P.Type.Connect, 2, P.encodeConnect('dual.test', tcpPort));
	await client.until(() => client.of(2).length > 0, 12000);
	const elapsed = Date.now() - started;
	const info = client.of(2, P.Type.Connected)[0];
	check('dual-stack: a dead first address costs about 250 ms, and the live second one is the connection', info !== undefined && P.json<P.Connected>(info.payload).remoteAddress === '127.0.0.1' && elapsed < 2500, `${elapsed} ms, ${info === undefined ? JSON.stringify(P.decodeReason(client.of(2)[0]?.payload ?? new Uint8Array(1))) : 'connected'}`);
	client.close();
	await running.close();
}
{
	// one session with a long line of slow names does not keep another session's lookup waiting behind it
	const running = await start({
		policy: { allow: ['127.0.0.1:*'] },
		limits: { maxLookupsRunning: 2, maxLookupsPerSession: 4, resolveTimeoutMs: 6000 },
		hooks: { lookup: (async (name: string) => { if (String(name).startsWith('slow-')) await sleep(2000); return [{ address: '127.0.0.1', family: 4 }]; }) as never },
	});
	const a = asClient(await Client.open(running));
	const b = asClient(await Client.open(running));
	for (let index = 1; index <= 12; index++) a.send(P.Type.Connect, index * 2, P.encodeConnect(`slow-${index}.test`, tcpPort));
	await sleep(300);
	const started = Date.now();
	b.send(P.Type.Connect, 2, P.encodeConnect('fast.test', tcpPort));
	const served = await b.until(() => b.of(2, P.Type.Connected).length > 0, 6000);
	const waited = Date.now() - started;
	await a.until(() => [2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24].every((stream) => a.of(stream).length > 0), 12000);
	const refusedFast = [2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24].filter((stream) => a.of(stream)[0]?.type === P.Type.Fail && /outstanding/.test(P.decodeReason(a.of(stream)[0].payload).detail)).length;
	check('lookup fairness: another session\'s lookup is served in about one slow lookup, not behind the whole line', served && waited < 3500, `${waited} ms`);
	check('lookup fairness: a session past its share of outstanding lookups is refused at once (EAI_AGAIN) instead of queueing', refusedFast >= 6, `${refusedFast} of 12 refused`);
	a.close();
	b.close();
	await running.close();
}
{
	// half-close: the peer ends its side, the client still writes, and it arrives
	let late = '';
	const server = net.createServer({ allowHalfOpen: true }, (socket) => { socket.on('error', () => {}); socket.on('data', (data) => { late += data; }); socket.end('hello'); });
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const port = (server.address() as net.AddressInfo).port;
	const running = await start({ policy: { allow: ['127.0.0.1:*'] } });
	const client = asClient(await Client.open(running));
	client.send(P.Type.Connect, 2, P.encodeConnect('127.0.0.1', port));
	await client.until(() => client.of(2, P.Type.End).length > 0, 3000);
	client.send(P.Type.Data, 2, new TextEncoder().encode('late'));
	client.send(P.Type.End, 2);
	await client.until(() => client.of(2, P.Type.Close).length > 0, 3000);
	check('half-close: after the peer ends its side the client can still write, and the peer reads it', late === 'late' && client.of(2, P.Type.End).length > 0, JSON.stringify(late));
	client.close();
	await running.close();
	server.close();
}

// ---- session end releases every socket
{
	const running = await start(allowLocal);
	const before = connections.length;
	const client = asClient(await Client.open(running));
	for (let index = 1; index <= 3; index++) client.send(P.Type.Connect, index * 2, P.encodeConnect('127.0.0.1', tcpPort));
	await client.until(() => client.of(6, P.Type.Connected).length > 0);
	client.ws.terminate();
	await sleep(300);
	const open = connections.slice(before).filter((socket) => !socket.destroyed).length;
	check('session: closing the WebSocket closes every TCP connection it opened', open === 0 && running.gateway.stats().sessions === 0, `${open} still open, ${running.gateway.stats().sessions} sessions`);
	await running.close();
}

tcp.close();
for (const socket of connections) socket.destroy();
console.log(failures.length === 0 ? '\nall checks passed' : `\n${failures.length} check(s) failed: ${failures.join('; ')}`);
process.exit(failures.length === 0 ? 0 : 1);
