/*
 * Wire-level checks of the gateway's inbound half: a raw owc-gw.v1 client, a real HTTP server for the gateway to share, a local
 * test server standing in for the guest, and the `ws` package for both the control session and an opaque 101 upgrade.
 * `pnpm check:gateway` runs this after the existing suites (exits 1 when a check fails). The gateway token is never printed.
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
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(predicate: () => boolean, ms = 4000): Promise<boolean> {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (predicate()) return true;
		await sleep(5);
	}
	return predicate();
}

class Client {
	readonly frames: P.Frame[] = [];
	welcome: P.Welcome | null = null;
	onInbound: (stream: number, open: P.InboundOpen) => void = () => {};
	onFrame: (frame: P.Frame) => void = () => {};
	constructor(readonly ws: WebSocket) {
		ws.on('message', (data: Buffer) => {
			const frame = P.decodeFrame(new Uint8Array(data));
			if (frame === null) return;
			if (frame.type === P.Type.Welcome) this.welcome = P.json<P.Welcome>(frame.payload);
			this.frames.push(frame);
			if (frame.type === P.Type.Inbound) {
				try { this.onInbound(frame.stream, P.json<P.InboundOpen>(frame.payload)); } catch { /* a malformed INBOUND is a failed check, not a crash */ }
			}
			this.onFrame(frame);
		});
		ws.on('error', () => {});
	}
	send(type: number, stream: number, payload?: Uint8Array | string): void {
		this.ws.send(P.encodeFrame(type, stream, payload), { binary: true });
	}
	of(stream: number, type?: number): P.Frame[] {
		return this.frames.filter((frame) => frame.stream === stream && (type === undefined || frame.type === type));
	}
	close(): void { this.ws.close(); }
}

interface GuestHandlers { onData(bytes: Buffer): void; onEnd(): void; onClose(): void; }
interface GuestState extends GuestHandlers { ended: boolean; closed: boolean; }

/** A stand-in for the container's uplink: accepts odd streams, honours CREDIT accounting and pipes bytes. */
class Guest {
	private readonly streams = new Map<number, GuestState>();
	private readonly maxFrame: number;
	constructor(private readonly client: Client) {
		this.maxFrame = client.welcome?.maxFrame ?? 65536;
	}
	open(stream: number, handlers: { onData(bytes: Buffer): void; onEnd(): void }): void {
		this.streams.set(stream, { ...handlers, onClose: () => {}, ended: false, closed: false });
		this.client.send(P.Type.Accept, stream);
	}
	handle(frame: P.Frame): void {
		const state = this.streams.get(frame.stream);
		if (state === undefined) return;
		switch (frame.type) {
			case P.Type.Data: {
				const bytes = Buffer.from(frame.payload);
				this.client.send(P.Type.Credit, frame.stream, P.encodeCredit(bytes.length));
				state.onData(bytes);
				return;
			}
			case P.Type.Credit:
				return;
			case P.Type.End:
				if (!state.ended) { state.ended = true; state.onEnd(); }
				return;
			case P.Type.Close:
				if (!state.closed) {
					state.closed = true;
					this.streams.delete(frame.stream);
					state.onClose();
				}
				return;
			default:
				return;
		}
	}
	write(stream: number, bytes: Buffer): void {
		if (this.streams.get(stream) === undefined || bytes.length === 0) return;
		let offset = 0;
		while (offset < bytes.length) {
			const chunk = bytes.subarray(offset, Math.min(bytes.length, offset + this.maxFrame));
			this.client.send(P.Type.Data, stream, chunk);
			offset += chunk.length;
		}
	}
	end(stream: number): void {
		if (this.streams.get(stream) !== undefined) this.client.send(P.Type.End, stream);
	}
	close(stream: number): void {
		if (this.streams.get(stream) !== undefined) this.client.send(P.Type.Close, stream, P.encodeReason(P.Reason.Ok, ''));
	}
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
		req.setTimeout(6000, () => { req.destroy(); finish({ status: 0, body: '', headers: {} }); });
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
	const localWss = new WebSocketServer({ noServer: true });
	const local = http.createServer((req, res) => {
		res.setHeader('X-Test-Server', 'guest');
		res.end(`guest:${req.url ?? ''}:${req.headers.host ?? ''}`);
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

	const gateway = createGateway({ token, log: () => {} });
	const server = http.createServer((req, res) => {
		if (!gateway.handleRequest(req, res)) { res.writeHead(404); res.end('not found'); }
	});
	server.on('upgrade', (req, socket, head) => {
		if (!gateway.handleUpgrade(req, socket, head)) {
			socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
			socket.destroy();
		}
	});
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const gatewayPort = (server.address() as net.AddressInfo).port;

	let activeClient: Client | null = null;
	try {
		const ws = new WebSocket(`ws://127.0.0.1:${gatewayPort}${gateway.path}`, [P.SUBPROTOCOL, P.TOKEN_SUBPROTOCOL_PREFIX + token], {
			headers: { Host: `localhost:${gatewayPort}`, Origin: `http://localhost:${gatewayPort}` },
		});
		const client = new Client(ws);
		activeClient = client;
		const handshake = await new Promise<'open' | number>((resolve) => {
			ws.once('open', () => resolve('open'));
			ws.once('unexpected-response', (_req, res) => { resolve(res.statusCode ?? 0); res.resume(); });
			ws.once('error', () => resolve(0));
		});
		check('handshake: a client with the token gets a session', handshake === 'open');
		if (handshake !== 'open') return;
		await until(() => client.welcome !== null, 2000);
		check('WELCOME: inbound feature advertised', client.welcome?.features.includes('inbound') === true);
		check('WELCOME: publicBase is set from the validated control Host', client.welcome?.publicBase?.domain === 'localhost' && client.welcome?.publicBase?.port === gatewayPort);
		const guest = new Guest(client);
		client.onFrame = (frame) => guest.handle(frame);
		client.onInbound = (stream, open) => {
			if (open.kind === 'tcp') {
				guest.open(stream, { onData: (bytes) => guest.write(stream, bytes), onEnd: () => guest.end(stream) });
				return;
			}
			const socket = net.connect(targetPort, '127.0.0.1', () => {});
			localSockets.push(socket);
			guest.open(stream, { onData: (bytes) => socket.write(bytes), onEnd: () => socket.end() });
			socket.on('data', (chunk: Buffer) => guest.write(stream, chunk));
			socket.on('end', () => guest.end(stream));
			socket.on('error', () => guest.close(stream));
			socket.on('close', () => guest.close(stream));
		};

		// ---- EXPOSE tcp: the gateway mints the port and ignores bind/port/label
		client.send(P.Type.Expose, 2, JSON.stringify({ kind: 'tcp', targetPort, bind: '0.0.0.0', port: 12345, label: 'guessme' }));
		await until(() => client.of(2, P.Type.Exposed).length > 0 || client.of(2, P.Type.Fail).length > 0);
		const tcpFrame = client.of(2, P.Type.Exposed)[0];
		check('EXPOSE tcp: EXPOSED replied', tcpFrame !== undefined);
		const tcp = tcpFrame === undefined ? null : P.json<P.Exposed>(tcpFrame.payload);
		check('EXPOSE tcp: gateway allocated a loopback port', tcp !== null && tcp.kind === 'tcp' && Number.isInteger(tcp.port) && (tcp.port ?? 0) > 0 && tcp.host === '127.0.0.1' && tcp.url === null);
		check('EXPOSE tcp: client bind/port/label are inert', tcp !== null && tcp.port !== 12345 && !JSON.stringify(tcp).includes('guessme') && !JSON.stringify(tcp).includes('0.0.0.0'));

		// ---- raw TCP echo, DATA/CREDIT/END/CLOSE and half-close
		if (tcp?.port !== null && tcp?.port !== undefined) {
			const echo = await new Promise<{ text: string; ended: boolean }>((resolve) => {
				const socket = net.connect(tcp.port as number, '127.0.0.1');
				let text = '';
				let ended = false;
				socket.on('connect', () => socket.write('ping'));
				socket.on('data', (chunk: Buffer) => {
					text += chunk.toString('latin1');
					if (text.includes('ping')) socket.end();
				});
				socket.on('end', () => { ended = true; });
				socket.on('close', () => resolve({ text, ended }));
				socket.on('error', () => resolve({ text, ended }));
				socket.setTimeout(6000, () => { socket.destroy(); });
			});
			check('TCP: bytes round trip through INBOUND', echo.text.includes('ping'));
			check('TCP: half-close reaches the guest and back', echo.ended);
			const inbound = client.frames.find((frame) => frame.type === P.Type.Inbound);
			const stream = inbound?.stream ?? 0;
			await until(() => client.of(stream, P.Type.End).length > 0 && client.of(stream, P.Type.Close).length > 0, 3000);
			check('TCP: DATA and CREDIT frames were exchanged', client.of(stream, P.Type.Data).length > 0 && client.of(stream, P.Type.Credit).length > 0);
			const kinds = client.of(stream).map((frame) => frame.type.toString(16));
		check('TCP: END and CLOSE were observed on the odd stream', client.of(stream, P.Type.End).length > 0 && client.of(stream, P.Type.Close).length > 0, `frames=${kinds.join(' ')}`);
		}

		// ---- UNEXPOSE: CLOSE(Ok) and the port really closes
		if (tcp !== null) {
			client.send(P.Type.Unexpose, 2, P.encodeExposureId(tcp.id));
			await until(() => client.of(2, P.Type.Close).length > 0);
			const close = client.of(2, P.Type.Close)[0];
			check('UNEXPOSE: CLOSE(Ok) on the same even stream', close !== undefined && P.decodeReason(close.payload).reason === P.Reason.Ok);
			check('UNEXPOSE: the allocated port is closed', await portIsClosed(tcp.port as number));
		}

		// ---- EXPOSE http: minted label, gateway port, control routes stay off that namespace
		client.send(P.Type.Expose, 4, JSON.stringify({ kind: 'http', targetPort }));
		await until(() => client.of(4, P.Type.Exposed).length > 0 || client.of(4, P.Type.Fail).length > 0);
		const httpFrame = client.of(4, P.Type.Exposed)[0];
		check('EXPOSE http: EXPOSED replied', httpFrame !== undefined);
		const exposed = httpFrame === undefined ? null : P.json<P.Exposed>(httpFrame.payload);
		check('EXPOSE http: 16-char base32 label', exposed !== null && /^[a-z2-7]{16}\.localhost$/.test(exposed.host));
		check('EXPOSE http: url uses the gateway port', exposed !== null && exposed.url === `http://${exposed.host}:${gatewayPort}/` && exposed.port === gatewayPort);
		if (exposed !== null) {
			const hostHeader = `${exposed.host}:${gatewayPort}`;
			const page = await request({ host: '127.0.0.1', port: gatewayPort, path: '/hello', headers: { Host: hostHeader } });
			check('HTTP exposure: the local test server is reached', page.status === 200, String(page.status));
			check('HTTP exposure: path and original Host reach the guest', page.body.includes('/hello') && page.body.includes(exposed.host));
			check('HTTP exposure: guest headers survive the bridge', page.headers['x-test-server'] === 'guest');
			const control = await request({ host: '127.0.0.1', port: gatewayPort, path: gateway.path + '/info', headers: { Host: `localhost:${gatewayPort}` } });
			check('control: /info still works on an exact loopback name', control.status === 200 && control.body.includes(token));
			const stolen = await request({ host: '127.0.0.1', port: gatewayPort, path: gateway.path + '/info', headers: { Host: hostHeader } });
			check('control: /info is not reachable under an exposure Host', stolen.status === 421 && !stolen.body.includes(token), String(stolen.status));
			const unknown = await request({ host: '127.0.0.1', port: gatewayPort, path: '/', headers: { Host: `unknown.localhost:${gatewayPort}` } });
			check('unknown .localhost label -> 421', unknown.status === 421, String(unknown.status));
			const unregistered = await request({ host: '127.0.0.1', port: gatewayPort, path: '/', headers: { Host: `abcdefghijklmn2p.localhost:${gatewayPort}` } });
			check('well-formed but unregistered label -> 421', unregistered.status === 421, String(unregistered.status));

			// ---- a WebSocket 101 upgrade is relayed as opaque bytes
			const wsResult = await new Promise<{ opened: boolean; echo: string }>((resolve) => {
				let settled = false;
				let echo = '';
				const finish = (value: { opened: boolean; echo: string }): void => { if (!settled) { settled = true; resolve(value); } };
				const upgrade = new WebSocket(`ws://127.0.0.1:${gatewayPort}/ws`, { headers: { Host: hostHeader } });
				upgrade.on('open', () => upgrade.send('opaque'));
				upgrade.on('message', (data: Buffer) => { echo = data.toString('utf8'); upgrade.close(); });
				upgrade.on('close', () => finish({ opened: true, echo }));
				upgrade.on('error', () => finish({ opened: false, echo }));
				upgrade.on('unexpected-response', (_req, res) => { res.resume(); finish({ opened: false, echo: '' }); });
				const timer = setTimeout(() => { upgrade.terminate(); finish({ opened: false, echo }); }, 8000);
				timer.unref();
			});
			check('WebSocket: raw 101 upgrade is relayed', wsResult.opened);
			check('WebSocket: frames remain opaque bytes', wsResult.echo === 'opaque');

			// ---- per-session exposure cap
			const extra: P.Exposed[] = [];
			for (let index = 0; index < 7; index++) {
				const stream = 6 + index * 2;
				client.send(P.Type.Expose, stream, JSON.stringify({ kind: 'tcp', targetPort }));
				await until(() => client.of(stream, P.Type.Exposed).length > 0 || client.of(stream, P.Type.Fail).length > 0);
				const frame = client.of(stream, P.Type.Exposed)[0];
				if (frame !== undefined) extra.push(P.json<P.Exposed>(frame.payload));
			}
			check('caps: eight exposures are allowed for one session', extra.length === 7 && gateway.stats().exposures === 8, String(gateway.stats().exposures));
			client.send(P.Type.Expose, 20, JSON.stringify({ kind: 'tcp', targetPort }));
			await until(() => client.of(20, P.Type.Fail).length > 0);
			const capped = client.of(20, P.Type.Fail)[0];
			check('caps: the ninth EXPOSE fails with Limit', capped !== undefined && P.decodeReason(capped.payload).reason === P.Reason.Limit);
			for (let index = 0; index < extra.length; index++) {
				const stream = 6 + index * 2;
				client.send(P.Type.Unexpose, stream, P.encodeExposureId(extra[index].id));
				await until(() => client.of(stream, P.Type.Close).length > 0);
			}
			check('caps: UNEXPOSE releases every extra exposure', gateway.stats().exposures === 1, String(gateway.stats().exposures));

			// ---- session close destroys every listener
			client.send(P.Type.Expose, 22, JSON.stringify({ kind: 'tcp', targetPort }));
			await until(() => client.of(22, P.Type.Exposed).length > 0 || client.of(22, P.Type.Fail).length > 0);
			const lastFrame = client.of(22, P.Type.Exposed)[0];
			const last = lastFrame === undefined ? null : P.json<P.Exposed>(lastFrame.payload);
			check('session close: a fresh TCP exposure was allocated', last !== null && Number.isInteger(last.port));
			client.close();
			await until(() => gateway.stats().sessions === 0, 4000);
			check('session close: no session remains', gateway.stats().sessions === 0);
			if (last !== null) check('session close: its TCP listener is gone', await portIsClosed(last.port as number));
			const stale = await request({ host: '127.0.0.1', port: gatewayPort, path: '/', headers: { Host: hostHeader } });
			check('session close: its HTTP label is gone', stale.status === 421, String(stale.status));
			check('session close: no exposure remains', gateway.stats().exposures === 0, String(gateway.stats().exposures));
		}
	} finally {
		for (const socket of localSockets) socket.destroy();
		activeClient?.close();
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
