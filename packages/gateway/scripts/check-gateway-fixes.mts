/*
 * Regression checks for the confirmed findings of the final adversarial verification swarm.
 * Each check names the finding it guards. Everything runs on ephemeral loopback ports with a
 * bounded half-open deadline, so a relay that never terminates fails instead of hanging the gate.
 * No gateway token is printed, stored or put in a URL.
 */
import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import WebSocket, { WebSocketServer } from 'ws';
import { newToken } from '../src/access.ts';
import { createGateway } from '../src/server.ts';
import * as P from '../src/protocol.ts';

const failures: string[] = [];
function check(name: string, ok: boolean, detail = ''): void {
	console.log(`CHECK ${ok ? 'PASS' : 'FAIL'} ${name}${detail === '' ? '' : ' -- ' + detail}`);
	if (!ok) failures.push(name);
}
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
async function until(predicate: () => boolean, ms = 4000): Promise<boolean> {
	const end = Date.now() + ms;
	while (Date.now() < end) { if (predicate()) return true; await sleep(5); }
	return predicate();
}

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
	inbound(): P.Frame[] { return this.frames.filter((frame) => frame.type === P.Type.Inbound); }
	close(): void { this.ws.close(); }
}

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
function portIsClosed(port: number): Promise<boolean> {
	return new Promise<boolean>((resolve) => {
		let settled = false;
		const finish = (closed: boolean): void => { if (!settled) { settled = true; resolve(closed); } };
		const socket = net.connect(port, '127.0.0.1');
		socket.once('connect', () => { socket.destroy(); finish(false); });
		socket.once('error', () => finish(true));
		socket.setTimeout(1500, () => { socket.destroy(); finish(true); });
	});
}

async function main(): Promise<void> {
	const token = newToken();
	const localSockets: net.Socket[] = [];
	const upstreamSockets = new Set<net.Socket>();
	const slowSockets: net.Socket[] = [];
	const big = Buffer.alloc(P.MAX_FETCH_BODY_BYTES + 1024 * 1024, 0x61);
	const okBody = Buffer.alloc(10 * 1024 * 1024, 0x62);
	const localWss = new WebSocketServer({ noServer: true });
	const local = http.createServer((req, res) => {
		const url = req.url ?? '/';
		if (url.startsWith('/big')) {
			res.writeHead(200, { 'content-type': 'application/octet-stream' });
			res.end(big);
			return;
		}
		if (url.startsWith('/ok')) {
			res.writeHead(200, { 'content-type': 'application/octet-stream' });
			res.end(okBody);
			return;
		}
		if (url.startsWith('/slow')) { slowSockets.push(req.socket); return; } // deliberately never answered
		res.writeHead(200, { 'content-type': 'text/plain' });
		res.end('guest');
	});
	local.on('connection', (socket) => {
		upstreamSockets.add(socket);
		socket.on('close', () => upstreamSockets.delete(socket));
		socket.on('error', () => {});
	});
	local.on('upgrade', (req, socket, head) => {
		localWss.handleUpgrade(req, socket, head, (ws) => {
			ws.on('message', (data: Buffer) => ws.send(data));
			ws.on('error', () => {});
		});
	});
	local.listen(0, '127.0.0.1');
	await once(local, 'listening');
	const targetPort = (local.address() as net.AddressInfo).port;

	const gateway = createGateway({
		token, policy: { allow: ['127.0.0.1:*'] }, log: () => {},
		limits: { window: 64 * 1024, maxFrame: 64 * 1024, tcpIdleMs: 0, halfOpenTimeoutMs: 400, acceptTimeoutMs: 2000 },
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

	async function connect(hostPort: number, label: string): Promise<Raw> {
		const ws = new WebSocket(`ws://127.0.0.1:${gatewayPort}${gateway.path}`, [P.SUBPROTOCOL, P.TOKEN_SUBPROTOCOL_PREFIX + token], {
			headers: { Host: `localhost:${hostPort}`, Origin: `http://localhost:${hostPort}` },
		});
		const raw = new Raw(ws);
		clients.push(raw);
		const state = await new Promise<'open' | 'refused'>((resolve) => {
			ws.once('open', () => resolve('open'));
			ws.once('unexpected-response', (_req, res) => { res.resume(); resolve('refused'); });
			ws.once('error', () => resolve('refused'));
		});
		check(`${label}: control handshake succeeds`, state === 'open');
		await until(() => raw.welcome !== null, 2000);
		return raw;
	}

	function endpoint(path: string, extra: Record<string, unknown> = {}): Promise<Reply> {
		const body = JSON.stringify({
			method: 'GET', url: `http://127.0.0.1:${targetPort}${path}`, headers: [], bodyBase64: '', redirect: 'manual', ...extra,
		});
		return request({
			host: '127.0.0.1', port: gatewayPort, path: gateway.path + '/fetch', method: 'POST',
			headers: {
				Host: `localhost:${gatewayPort}`, Origin: `http://localhost:${gatewayPort}`,
				'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)),
				'x-owc-gateway-token': token,
			},
		}, body);
	}

	async function exposeTcp(raw: Raw, stream: number): Promise<P.Exposed | null> {
		raw.send(P.Type.Expose, stream, JSON.stringify({ kind: 'tcp', targetPort }));
		await until(() => raw.of(stream, P.Type.Exposed).length > 0 || raw.of(stream, P.Type.Fail).length > 0, 3000);
		const frame = raw.of(stream, P.Type.Exposed)[0];
		return frame === undefined ? null : P.json<P.Exposed>(frame.payload);
	}

	try {
		const client = await connect(gatewayPort, 'V1 baseline');

		// ---- V3-phantom-frame: the FETCH frame is now implemented, but a malformed one is still refused before any dialling
		check('V3-phantom-frame: WELCOME advertises the fetch feature', client.welcome !== null && client.welcome.features.includes('fetch'));
		client.send(P.Type.Fetch, 2, JSON.stringify({ method: 'GET', url: 'http://127.0.0.1/' }));
		await until(() => client.of(2, P.Type.Fail).length > 0, 2000);
		const refused = client.of(2, P.Type.Fail)[0];
		check('V3-phantom-frame: an authenticated malformed FETCH frame is refused as BadRequest', refused !== undefined && P.decodeReason(refused.payload).reason === P.Reason.BadRequest);

		// ---- V1-ports-exhaust + V2-EXPOSE-EADDRINUSE: repeated cycles never exhaust ports
		let cycles = 0;
		let noFail = true;
		let allPortsClosed = true;
		for (let index = 0; index < 30; index++) {
			const stream = 100 + index * 2;
			const exposed = await exposeTcp(client, stream);
			if (exposed === null || exposed.port === null || !Number.isInteger(exposed.port) || exposed.port < 1) { noFail = false; break; }
			client.send(P.Type.Unexpose, stream, P.encodeExposureId(exposed.id));
			await until(() => client.of(stream, P.Type.Close).length > 0, 3000);
			if (client.of(stream, P.Type.Close).length === 0) { noFail = false; break; }
			if (!(await portIsClosed(exposed.port as number))) allPortsClosed = false;
			cycles++;
		}
		check('V1-ports-exhaust: 30 EXPOSE/UNEXPOSE cycles all succeed', cycles === 30 && noFail, `cycles=${cycles}`);
		check('V2-EXPOSE-EADDRINUSE: no bind failure in 30 cycles', noFail);
		check('V1-ports-exhaust: every bridge port is closed after UNEXPOSE', allPortsClosed);
		check('V1-ports-exhaust: no exposure is retained', gateway.stats().exposures === 0, String(gateway.stats().exposures));

		// ---- V1-publicbase-poison: a second session with a forged Host port changes nothing
		const first = await exposeTcp(client, 300);
		check('V1-publicbase-poison: first session still gets an exposure', first !== null);
		const attacker = await connect(12345, 'V1 forgedHost');
		check('V1-publicbase-poison: the forged Host port is not echoed in WELCOME', attacker.welcome?.publicBase?.port === gatewayPort, String(attacker.welcome?.publicBase?.port));
		client.send(P.Type.Expose, 302, JSON.stringify({ kind: 'http', targetPort }));
		await until(() => client.of(302, P.Type.Exposed).length > 0, 3000);
		const httpFrame = client.of(302, P.Type.Exposed)[0];
		const httpExposed = httpFrame === undefined ? null : P.json<P.Exposed>(httpFrame.payload);
		check('V1-publicbase-poison: first session URL uses the real port', httpExposed !== null && httpExposed.url === `http://${httpExposed.host}:${gatewayPort}/`, String(httpExposed?.url));
		const info = await request({ host: '127.0.0.1', port: gatewayPort, path: gateway.path + '/info', headers: { Host: `localhost:${gatewayPort}` } });
		let infoBase: { publicBase?: { port?: number } } = {};
		try { infoBase = JSON.parse(info.body) as typeof infoBase; } catch { /* failed check below */ }
		check('V1-publicbase-poison: /info reports the real port', info.status === 200 && infoBase.publicBase?.port === gatewayPort, JSON.stringify(infoBase.publicBase ?? {}));
		client.send(P.Type.Unexpose, 300, P.encodeExposureId(first?.id ?? 0));
		client.send(P.Type.Unexpose, 302, P.encodeExposureId(httpExposed?.id ?? 0));
		await until(() => client.of(300, P.Type.Close).length > 0 && client.of(302, P.Type.Close).length > 0, 3000);

		// ---- V2-RELAY-STALL-LEAK: dead peer + non-reading client terminates
		const stalled = await exposeTcp(client, 400);
		check('V2-RELAY-STALL-LEAK: exposure allocated', stalled !== null);
		if (stalled !== null) {
			const peer = net.connect(stalled.port as number, '127.0.0.1');
			localSockets.push(peer);
			await until(() => client.inbound().length > 0, 3000);
			const inbound = client.inbound().at(-1);
			check('V2-RELAY-STALL-LEAK: INBOUND arrived', inbound !== undefined);
			if (inbound !== undefined) {
				const odd = inbound.stream;
				client.send(P.Type.Accept, odd);
				peer.write(Buffer.alloc(512 * 1024, 0x63));
				await sleep(80);
				peer.destroy();
				await until(() => client.of(odd, P.Type.Close).length > 0, 2500);
				check('V2-RELAY-STALL-LEAK: a dead peer with queued DATA gets a terminal CLOSE', client.of(odd, P.Type.Close).length > 0, `closes=${client.of(odd, P.Type.Close).length}`);
				check('V2-RELAY-STALL-LEAK: the stream slot is released', gateway.stats().streams === 0, String(gateway.stats().streams));
			}
			client.send(P.Type.Unexpose, 400, P.encodeExposureId(stalled.id));
			await until(() => client.of(400, P.Type.Close).length > 0, 3000);
		}

		// ---- V2-RELAY-NO-CLOSE-ACK: client CLOSE on an odd stream gets exactly one terminal CLOSE
		const variants: Array<{ label: string; accept: boolean; reason: number }> = [
			{ label: 'pre-accept Ok', accept: false, reason: P.Reason.Ok },
			{ label: 'pre-accept Reset', accept: false, reason: P.Reason.Reset },
			{ label: 'post-accept Ok', accept: true, reason: P.Reason.Ok },
			{ label: 'post-accept Reset', accept: true, reason: P.Reason.Reset },
		];
		for (let index = 0; index < variants.length; index++) {
			const variant = variants[index];
			const stream = 500 + index * 2;
			const exposed = await exposeTcp(client, stream);
			if (exposed === null) { check(`V2-RELAY-NO-CLOSE-ACK ${variant.label}: exposure allocated`, false); continue; }
			const before = client.inbound().length;
			const peer = net.connect(exposed.port as number, '127.0.0.1');
			localSockets.push(peer);
			await until(() => client.inbound().length > before, 3000);
			const inbound = client.inbound().at(-1);
			if (inbound === undefined) { check(`V2-RELAY-NO-CLOSE-ACK ${variant.label}: INBOUND arrived`, false); continue; }
			if (variant.accept) client.send(P.Type.Accept, inbound.stream);
			client.send(P.Type.Close, inbound.stream, P.encodeReason(variant.reason));
			await until(() => client.of(inbound.stream, P.Type.Close).length > 0, 2000);
			check(`V2-RELAY-NO-CLOSE-ACK ${variant.label}: exactly one terminal CLOSE`, client.of(inbound.stream, P.Type.Close).length === 1, `closes=${client.of(inbound.stream, P.Type.Close).length}`);
			peer.destroy();
			client.send(P.Type.Unexpose, stream, P.encodeExposureId(exposed.id));
			await until(() => client.of(stream, P.Type.Close).length > 0, 3000);
		}

		// ---- V3-response-size: an upstream answer too large is refused by the gateway itself
		const tooBig = await endpoint('/big');
		check('V3-response-size: a 12 MiB upstream answer is refused with 413, not 200', tooBig.status === 413, String(tooBig.status));
		const fits = await endpoint('/ok');
		let answer: { bodyBase64?: string } = {};
		try { answer = JSON.parse(fits.body) as typeof answer; } catch { /* failed check below */ }
		check('V3-response-size: a 10 MiB upstream answer succeeds', fits.status === 200 && typeof answer.bodyBase64 === 'string', String(fits.status));
		check('V3-response-size: its JSON answer fits the shared 16 MiB cap', fits.body.length <= P.MAX_FETCH_JSON_BYTES, `${fits.body.length} <= ${P.MAX_FETCH_JSON_BYTES}`);

		// ---- V3-timeout-leak: a short deadline and a client abort both destroy the upstream socket
		const slowCountBefore = slowSockets.length;
		const slow = await endpoint('/slow', { timeoutMs: 250 });
		const slowOpened = await until(() => slowSockets.length > slowCountBefore && slowSockets[slowCountBefore].destroyed, 2500);
		const slowSocket = slowSockets[slowCountBefore];
		check('V3-timeout-leak: a 250 ms deadline answers 504', slow.status === 504, String(slow.status));
		check('V3-timeout-leak: a NEW upstream socket was opened and destroyed', slowOpened && slowSocket !== undefined && slowSocket.destroyed && upstreamSockets.size === 0,
			`opened=${slowOpened} sockets=${upstreamSockets.size}`);

		const abortBody = JSON.stringify({
			method: 'GET', url: `http://127.0.0.1:${targetPort}/slow`, headers: [], bodyBase64: '', redirect: 'manual',
		});
		const abortCountBefore = slowSockets.length;
		await new Promise<void>((resolve) => {
			const req = http.request({
				host: '127.0.0.1', port: gatewayPort, path: gateway.path + '/fetch', method: 'POST',
				headers: {
					Host: `localhost:${gatewayPort}`, Origin: `http://localhost:${gatewayPort}`,
					'content-type': 'application/json', 'content-length': String(Buffer.byteLength(abortBody)),
					'x-owc-gateway-token': token,
				},
			}, (res) => res.resume());
			req.on('error', () => {});
			req.end(abortBody);
			setTimeout(() => { req.destroy(); resolve(); }, 120);
		});
		const abortOpened = await until(() => slowSockets.length > abortCountBefore && slowSockets[abortCountBefore].destroyed, 2500);
		const abortSocket = slowSockets[abortCountBefore];
		check('V3-timeout-leak: a disconnected client opens a NEW upstream socket and destroys it', abortOpened && abortSocket !== undefined && abortSocket.destroyed && upstreamSockets.size === 0,
			`opened=${abortOpened} sockets=${upstreamSockets.size}`);
		// ---- F1: a Session that relayed an inbound stream must not stay pinned after it closes.
		const registry = gateway.inbound as unknown as { inboundBySession: Map<unknown, number>; usedLabels: Set<string> };
		for (let index = 0; index < 6; index++) {
			const churn = await connect(gatewayPort, 'F1 churn');
			const exposure = await exposeTcp(churn, 900 + index * 2);
			if (exposure === null) { check('F1: churn exposure allocated', false); break; }
			const peer = net.connect(exposure.port as number, '127.0.0.1');
			localSockets.push(peer);
			await until(() => churn.inbound().length > 0, 3000);
			const inbound = churn.inbound().at(-1);
			if (inbound !== undefined) churn.send(P.Type.Accept, inbound.stream);
			churn.close();
			churn.send(P.Type.Unexpose, 900 + index * 2, P.encodeExposureId(exposure.id));
			peer.destroy();
		}
		await sleep(250);
		check('F1: closed sessions leave no inbound counter entries', registry.inboundBySession.size === 0, String(registry.inboundBySession.size));
		check('F1: the label ledger is bounded', registry.usedLabels.size <= 4096, String(registry.usedLabels.size));
	} finally {
		for (const socket of localSockets) socket.destroy();
		for (const client of clients) client.close();
		await gateway.close();
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		local.closeAllConnections();
		await new Promise<void>((resolve) => local.close(() => resolve()));
		await new Promise<void>((resolve) => localWss.close(() => resolve()));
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
