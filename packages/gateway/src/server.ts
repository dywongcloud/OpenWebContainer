/**
 * The gateway server: one authenticated WebSocket per container, many streams on it (see protocol.ts).
 *
 * What it does for a container: opens real TCP connections (after the policy has judged the ADDRESSES a name resolved to, and
 * connecting to the address it approved, never to the name again), answers DNS queries with the host's own resolver, and enforces
 * per-stream flow control so that a slow reader stalls only its own stream.
 *
 * What it refuses, in order: a Host header it does not serve (DNS rebinding), an Origin that is not the page's own (cross-site
 * WebSocket hijacking), a missing or wrong token, a session beyond the cap; then per stream: a destination the policy does not allow,
 * more streams than the session may hold, more connects per second than the budget, more bytes in flight than the window granted.
 *
 * It does not terminate TLS: bytes of an https or database-over-TLS connection pass through as the container's TLS engine wrote them.
 */
import { randomBytes } from 'node:crypto';
import dns from 'node:dns';
import type { IncomingMessage, ServerResponse } from 'node:http';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import { WebSocketServer, WebSocket, type RawData } from 'ws';
import { type AccessOptions, checkRequest, newToken, tokenMatches } from './access.js';
import { type Candidate, classifyAddress, Policy, type PolicyOptions } from './policy.js';
import * as P from './protocol.js';

export interface Limits {
	maxSessions: number;
	maxStreamsPerSession: number;
	/** New TCP connections per second a session may open, and the burst it may open at once (a token bucket). */
	connectsPerSecond: number;
	connectBurst: number;
	/** Bytes in flight per stream and direction. The container's memory for a stream it does not read is bounded by this. */
	window: number;
	maxFrame: number;
	connectTimeoutMs: number;
	resolveTimeoutMs: number;
	/** Concurrent name resolutions one session may have outstanding (the resolver shares libuv's four threads with the file system). */
	maxResolves: number;
	/** Name lookups running at once in all sessions, and waiting behind them (a lookup that cannot start waits; it is not refused). */
	maxLookupsRunning: number;
	maxLookupsWaiting: number;
	/** Name lookups one session may have outstanding, counted until the lookup really ends (a flood of slow names must not queue everyone else out). */
	maxLookupsPerSession: number;
	/** Open upstream TCP sockets in all sessions, and to one destination address and port. */
	maxUpstreamSockets: number;
	maxPerDestination: number;
	/** WebSocket handshakes in progress (before the session exists). */
	maxPendingUpgrades: number;
	/** Bytes queued for a session's WebSocket above which every stream stops reading its socket until the queue drains. */
	wsHighWater: number;
	/** A TCP connection with no traffic for this long is closed (0: never; databases keep connections open for hours). */
	tcpIdleMs: number;
}

export const DEFAULT_LIMITS: Limits = {
	maxSessions: 16,
	maxStreamsPerSession: 64,
	connectsPerSecond: 20,
	connectBurst: 40,
	window: 256 * 1024,
	maxFrame: 64 * 1024,
	connectTimeoutMs: 10_000,
	resolveTimeoutMs: 5_000,
	maxResolves: 32,
	maxLookupsRunning: 4,
	maxLookupsWaiting: 256,
	maxLookupsPerSession: 8,
	maxUpstreamSockets: 128,
	maxPerDestination: 32,
	maxPendingUpgrades: 32,
	wsHighWater: 1 << 20,
	tcpIdleMs: 0,
};

export interface GatewayOptions {
	policy?: PolicyOptions;
	access?: AccessOptions;
	/** The bearer token a client must present. Default: a new random one (read it from `gateway.token`). */
	token?: string;
	/** URL path of the WebSocket; the info endpoint lives at `<path>/info`. Default `/__owc/gateway`. */
	path?: string;
	limits?: Partial<Limits>;
	/** `generic` keeps destinations and rule hints out of refusal messages (for a gateway shared by people who must not learn the operator's network). */
	errorDetail?: 'full' | 'generic';
	/** Replace the resolver or the dialler (tests: a name with a black-holed first address, a resolver that is slow). */
	hooks?: { lookup?: typeof dns.promises.lookup; connect?: (options: net.NetConnectOpts) => net.Socket };
	/** Called for every notable event (session opened, refusal, connect, close). Never receives payload bytes or the token. */
	log?: (event: Record<string, unknown>) => void;
}

export interface Gateway {
	readonly token: string;
	readonly path: string;
	readonly policy: Policy;
	readonly limits: Limits;
	/** Handles the WebSocket upgrade when it is for this gateway's path; returns false (touching nothing) otherwise. */
	handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): boolean;
	/** Handles `GET <path>/info`; returns false (touching nothing) for any other request. */
	handleRequest(request: IncomingMessage, response: ServerResponse): boolean;
	/** What the info endpoint answers (without the token). */
	describe(): Record<string, unknown>;
	stats(): { sessions: number; streams: number; upstream: number };
	close(): Promise<void>;
}

/** Record types a container may ask for: addresses (0), A, AAAA, CNAME, NS, SOA, MX, TXT, SRV, NAPTR, CAA. Not PTR: a reverse lookup of a private address asks the operator's DNS about the operator's network. */
const RESOLVABLE: ReadonlySet<number> = new Set([0, 1, 28, 5, 2, 6, 15, 16, 33, 35, 257]);

const TCP_REASON_BY_CODE: Record<string, number> = {
	ECONNREFUSED: P.Reason.Refused,
	ECONNRESET: P.Reason.Reset,
	EHOSTUNREACH: P.Reason.Unreachable,
	ENETUNREACH: P.Reason.Unreachable,
	EHOSTDOWN: P.Reason.Unreachable,
	ETIMEDOUT: P.Reason.Timeout,
	ENOTFOUND: P.Reason.NotFound,
	ENODATA: P.Reason.NotFound,
	EAI_NONAME: P.Reason.NotFound,
	EAI_AGAIN: P.Reason.NetworkError,
	EADDRINUSE: P.Reason.AddressInUse,
	EACCES: P.Reason.Policy,
	EPERM: P.Reason.Policy,
};

function reasonOf(error: unknown): number {
	const code = (error as { code?: string } | null)?.code;
	return (code !== undefined && TCP_REASON_BY_CODE[code]) || P.Reason.NetworkError;
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout>;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(Object.assign(new Error(`${what} timed out after ${ms} ms`), { code: 'ETIMEDOUT' })), ms);
	});
	return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** A WebSocket subprotocol token (RFC 6455 / RFC 2616): a token with '/', '=', ':', ',' or a space cannot be offered, so the gateway would be unusable and nothing would say why. */
const TOKEN_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{22,}$/;

/**
 * At most `max` tasks run at once; the rest wait their turn (up to `maxWaiting`, beyond that they are refused). Waiters are served round
 * robin across owners (sessions), so one owner with a long line of slow tasks cannot keep everyone else behind it.
 */
class Gate {
	private running = 0;
	private waitingCount = 0;
	private readonly queues = new Map<unknown, Array<() => void>>();
	private readonly ring: unknown[] = [];
	private cursor = 0;
	constructor(private readonly max: number, private readonly maxWaiting: number) {}

	async run<T>(task: () => Promise<T>, deadline = Infinity, owner: unknown = null): Promise<T> {
		if (this.running >= this.max) {
			if (this.waitingCount >= this.maxWaiting) throw Object.assign(new Error('too many name lookups waiting'), { code: 'EAI_AGAIN' });
			await new Promise<void>((resolve) => {
				let queue = this.queues.get(owner);
				if (queue === undefined) {
					queue = [];
					this.queues.set(owner, queue);
					this.ring.push(owner);
				}
				queue.push(resolve);
				this.waitingCount++;
			});
			/* the caller gave up while this waited: the lookup would run for nobody, and the ones behind it are waiting */
			if (Date.now() > deadline) {
				this.handoff();
				throw Object.assign(new Error('lookup abandoned before it started'), { code: 'ETIMEDOUT' });
			}
		} else {
			this.running++;
		}
		try {
			return await task();
		} finally {
			this.handoff();
		}
	}

	/** The slot goes to the next waiter of the next owner in turn, or is freed. */
	private handoff(): void {
		if (this.ring.length === 0) {
			this.running--;
			return;
		}
		const index = this.cursor % this.ring.length;
		const queue = this.queues.get(this.ring[index]) as Array<() => void>;
		const next = queue.shift() as () => void;
		this.waitingCount--;
		if (queue.length === 0) {
			this.queues.delete(this.ring[index]);
			this.ring.splice(index, 1);
			this.cursor = index;
		} else {
			this.cursor = index + 1;
		}
		next();
	}
}

/** `2130706433`, `0x7f.1`, `127.1`, `0177.0.0.1`: ways an address can be written that a resolver takes for a name and that are not an IP literal. */
export function isNumericSpelling(name: string): boolean {
	return /^(?:0x[0-9a-f]+|\d+)(?:\.(?:0x[0-9a-f]+|\d+))*\.?$/i.test(name) && net.isIP(name) === 0;
}

/** A name a RESOLVE may ask about: letters, digits, dots, hyphens and underscores (SRV names), or an IP literal; not a numeric spelling of an address. */
function validQueryName(name: string): boolean {
	if (name.length === 0 || name.length > 253) return false;
	if (net.isIP(name) !== 0) return true;
	return /^[A-Za-z0-9._-]+$/.test(name) && !isNumericSpelling(name);
}

/** The request path without the query, taken without building a URL (an odd target like `//` makes `new URL` throw, and a throw there is a crash). */
function pathOf(target: string | undefined): string {
	const raw = target ?? '/';
	const end = raw.search(/[?#]/);
	return end < 0 ? raw : raw.slice(0, end);
}

interface Stream {
	/** A frame the client sent for this stream. */
	onFrame(frame: P.Frame): void;
	/** Tears the stream down. `notify` sends CLOSE to the client first. */
	destroy(reason: number, detail?: string, notify?: boolean): void;
}

/** Grants credit back to a peer in batches: one CREDIT frame per turn of the event loop, not one per chunk. */
class CreditBatcher {
	private owed = 0;
	private scheduled = false;
	constructor(private readonly flush: (bytes: number) => void) {}
	add(bytes: number): void {
		this.owed += bytes;
		if (this.scheduled) return;
		this.scheduled = true;
		setImmediate(() => {
			this.scheduled = false;
			const bytes = this.owed;
			this.owed = 0;
			if (bytes > 0) this.flush(bytes);
		});
	}
}

class TcpStream implements Stream {
	private socket: net.Socket | null = null;
	private state: 'starting' | 'open' | 'closed' = 'starting';
	/** Bytes the client has said it can still take; DATA beyond this waits in `queue`. */
	private sendCredit: number;
	private queue: Buffer[] = [];
	private endQueued = false;
	/** Bytes the client sent and this side has not yet flushed to the socket; more than the window is a protocol violation. */
	private unflushed = 0;
	private readonly credit: CreditBatcher;
	private readonly abort = new AbortController();
	private slot: string | null = null;
	/** The upstream socket is over but the client has not been sent everything it delivered: the close waits for the queue. */
	private closing: { reason: number; detail: string } | null = null;
	private waitingDrain = false;

	constructor(private readonly session: Session, readonly id: number, private readonly request: { host: string; port: number; family: 0 | 4 | 6 }) {
		this.sendCredit = session.limits.window;
		this.credit = new CreditBatcher((bytes) => session.send(P.Type.Credit, id, P.encodeCredit(bytes)));
	}

	/** Read through a method: the state changes while start() awaits, and the compiler would narrow a field read. */
	private isClosed(): boolean {
		return this.state === 'closed';
	}

	async start(): Promise<void> {
		const { host, port, family } = this.request;
		const gateway = this.session.gateway;
		try {
			const candidates = await gateway.resolveForConnect(host, family, this.session);
			if (this.isClosed()) return;
			const verdict = gateway.policy.evaluate(host, port, candidates);
			if (!verdict.ok) {
				gateway.log({ event: 'refused', session: this.session.id, host, port, reason: verdict.reason });
				return this.fail(P.Reason.Policy, gateway.detail(verdict.reason, 'blocked by the gateway policy'));
			}
			const slot = `${verdict.candidates[0].address.toLowerCase()}:${port}`;
			if (!gateway.reserve(slot)) return this.fail(P.Reason.Limit, 'too many connections open through the gateway');
			this.slot = slot;
			try {
				this.socket = await this.dialRace(verdict.candidates.slice(0, 4), port);
			} catch (error) {
				return this.fail(reasonOf(error), messageOf(error));
			}
			if (this.isClosed()) {
				this.socket?.destroy();
				return;
			}
		} catch (error) {
			return this.fail(reasonOf(error), messageOf(error));
		}
		this.state = 'open';
		const socket = this.socket;
		gateway.log({ event: 'connect', session: this.session.id, host, port, address: socket.remoteAddress });
		const connected: P.Connected = {
			family: socket.remoteFamily === 'IPv6' ? 6 : 4,
			remoteAddress: socket.remoteAddress ?? '',
			remotePort: socket.remotePort ?? port,
			localAddress: socket.localAddress ?? '',
			localPort: socket.localPort ?? 0,
		};
		this.session.send(P.Type.Connected, this.id, JSON.stringify(connected));
		if (this.session.limits.tcpIdleMs > 0) {
			socket.setTimeout(this.session.limits.tcpIdleMs, () => this.destroy(P.Reason.Timeout, 'idle timeout', true));
		}
		socket.on('data', (chunk: Buffer) => this.fromSocket(chunk));
		socket.on('end', () => {
			if (this.state !== 'open') return;
			if (this.queue.length === 0) this.session.send(P.Type.End, this.id);
			else this.endQueued = true;
		});
		socket.on('error', (error) => this.upstreamDone(reasonOf(error), messageOf(error)));
		socket.on('close', (hadError) => this.upstreamDone(hadError ? P.Reason.NetworkError : P.Reason.Ok, ''));
	}

	/**
	 * The upstream socket is over. What it delivered before that still goes to the client, so the CLOSE waits for the queue (a CLOSE
	 * that overtook queued data is a download with its tail cut off, and nothing says so).
	 */
	private upstreamDone(reason: number, detail: string): void {
		if (this.state === 'closed' || this.closing !== null) return;
		if (this.queue.length === 0) {
			if (this.endQueued) {
				this.endQueued = false;
				this.session.send(P.Type.End, this.id);
			}
			return this.finish(reason, detail);
		}
		this.closing = { reason, detail };
		this.flushQueue();
	}

	/**
	 * Tries the candidates as Node's own connect does (RFC 8305): the first at once and each next one 250 ms after the one before if nothing
	 * has connected yet; the first to connect wins and the rest are abandoned. A name with a broken IPv6 address in front does not cost 10 s.
	 */
	private dialRace(candidates: Candidate[], port: number): Promise<net.Socket> {
		return new Promise<net.Socket>((resolve, reject) => {
			const controllers: AbortController[] = [];
			let started = 0;
			let failed = 0;
			let settled = false;
			let last: unknown;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const abandon = () => { for (const controller of controllers) controller.abort(); };
			const next = (): void => {
				if (settled || started >= candidates.length) return;
				const controller = new AbortController();
				controllers.push(controller);
				const candidate = candidates[started++];
				this.dial(candidate, port, controller.signal).then((socket) => {
					if (settled) return void socket.destroy();
					settled = true;
					clearTimeout(timer);
					for (const other of controllers) if (other !== controller) other.abort();
					resolve(socket);
				}, (error: unknown) => {
					last = error;
					failed++;
					if (settled) return;
					if (started < candidates.length) {
						clearTimeout(timer);
						next();
					} else if (failed === candidates.length) {
						settled = true;
						reject(last);
					}
				});
				if (started < candidates.length) timer = setTimeout(next, 250);
			};
			this.abort.signal.addEventListener('abort', () => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				abandon();
				reject(Object.assign(new Error('connect aborted'), { code: 'ECONNABORTED' }));
			}, { once: true });
			next();
		});
	}

	private dial(candidate: Candidate, port: number, signal: AbortSignal): Promise<net.Socket> {
		const timeoutMs = this.session.limits.connectTimeoutMs;
		return new Promise<net.Socket>((resolve, reject) => {
			/* allowHalfOpen: when the peer ends its side the connection stays writable until the client ends its own (a TCP half-close, as on any socket) */
			const socket = this.session.gateway.dialSocket({ host: candidate.address, port, family: candidate.family, noDelay: true, autoSelectFamily: false, allowHalfOpen: true });
			const timer = setTimeout(() => fail(Object.assign(new Error(`connect ETIMEDOUT ${candidate.address}:${port}`), { code: 'ETIMEDOUT' })), timeoutMs);
			const onAbort = () => fail(Object.assign(new Error('connect aborted'), { code: 'ECONNABORTED' }));
			const done = () => {
				clearTimeout(timer);
				signal.removeEventListener('abort', onAbort);
				socket.removeListener('error', fail);
			};
			const fail = (error: Error) => {
				done();
				socket.destroy();
				reject(error);
			};
			signal.addEventListener('abort', onAbort, { once: true });
			socket.once('error', fail);
			socket.once('connect', () => {
				done();
				// the address the kernel connected to must be the one the policy approved (belt and braces against a stack that rewrote it)
				if (socket.remoteAddress !== undefined && !sameAddress(socket.remoteAddress, candidate.address)) {
					socket.destroy();
					reject(Object.assign(new Error('connected to an address the policy did not approve'), { code: 'EACCES' }));
					return;
				}
				socket.setKeepAlive(true, 60_000);
				resolve(socket);
			});
		});
	}

	onFrame(frame: P.Frame): void {
		if (this.state === 'closed') return;
		switch (frame.type) {
			case P.Type.Data: {
				if (this.state !== 'open' || this.socket === null) return this.session.violation(this.id, 'data before the stream was connected');
				const length = frame.payload.length;
				if (length > this.session.limits.maxFrame) return this.session.violation(this.id, 'data frame larger than maxFrame');
				this.unflushed += length;
				if (this.unflushed > this.session.limits.window) return this.session.violation(this.id, 'more data in flight than the window granted');
				this.socket.write(frame.payload, () => {
					this.unflushed -= length;
					if (this.state === 'open') this.credit.add(length);
				});
				return;
			}
			case P.Type.Credit: {
				/* credit is bytes the client has taken of what was sent: it can never put the total above the window */
				const granted = P.decodeCredit(frame.payload);
				if (this.sendCredit + granted > this.session.limits.window) return this.session.violation(this.id, 'credit above the window');
				this.sendCredit += granted;
				this.flushQueue();
				return;
			}
			case P.Type.End:
				this.socket?.end();
				return;
			case P.Type.Close:
				/* a reset is an abort; anything else is the client being done, and what it wrote is still to be sent */
				if (P.decodeReason(frame.payload).reason === P.Reason.Reset) this.destroy(P.Reason.Reset, '', false);
				else this.closeGracefully();
				return;
			default:
				return;
		}
	}

	/** The client is done with the stream: stop talking to it, but let what it already wrote reach the socket before the connection closes. */
	private closeGracefully(): void {
		if (this.state === 'closed') return;
		const socket = this.socket;
		this.state = 'closed';
		this.abort.abort();
		this.session.forget(this.id);
		/* The upstream socket lives on for a moment (what was written must reach it before the FIN), and it keeps its slot until it is gone:
		   a peer that never closes its side is destroyed after a few seconds, and until then it counts against the limits. */
		if (socket === null || socket.destroyed) {
			this.release();
			return;
		}
		socket.removeAllListeners('data');
		socket.on('data', () => {});
		socket.on('error', () => {});
		const timer = setTimeout(() => socket.destroy(), 3_000);
		timer.unref();
		socket.once('close', () => {
			clearTimeout(timer);
			this.release();
		});
		socket.end();
	}

	private fromSocket(chunk: Buffer): void {
		if (this.state !== 'open') return;
		this.queue.push(chunk);
		this.flushQueue();
	}

	private flushQueue(): void {
		const socket = this.socket;
		if (socket === null || this.state !== 'open') return;
		const maxFrame = this.session.limits.maxFrame;
		/* the WebSocket itself is backed up (the container reads slowly, or the link is): stop reading sockets until it drains */
		if (this.queue.length > 0 && this.session.congested()) {
			if (!socket.isPaused()) socket.pause();
			if (!this.waitingDrain) {
				this.waitingDrain = true;
				this.session.whenDrained(() => { this.waitingDrain = false; this.flushQueue(); });
			}
			return;
		}
		while (this.queue.length > 0 && this.sendCredit > 0) {
			const head = this.queue[0];
			const take = Math.min(head.length, maxFrame, this.sendCredit);
			this.session.send(P.Type.Data, this.id, head.subarray(0, take));
			this.sendCredit -= take;
			if (take === head.length) this.queue.shift();
			else this.queue[0] = head.subarray(take);
		}
		if (this.queue.length > 0) {
			if (!socket.isPaused()) socket.pause();
			return;
		}
		if (socket.isPaused() && !socket.destroyed) socket.resume();
		if (this.endQueued) {
			this.endQueued = false;
			this.session.send(P.Type.End, this.id);
		}
		if (this.closing !== null) {
			const { reason, detail } = this.closing;
			this.closing = null;
			this.finish(reason, detail);
		}
	}

	private release(): void {
		if (this.slot === null) return;
		this.session.gateway.unreserve(this.slot);
		this.slot = null;
	}

	/** The socket is finished (closed or failed): tell the client once, then forget the stream. */
	private finish(reason: number, detail: string): void {
		if (this.state === 'closed') return;
		this.state = 'closed';
		this.release();
		this.abort.abort();
		this.session.send(P.Type.Close, this.id, P.encodeReason(reason, detail));
		this.session.forget(this.id);
	}

	private fail(reason: number, detail: string): void {
		if (this.state === 'closed') return;
		this.state = 'closed';
		this.release();
		this.abort.abort();
		this.session.send(P.Type.Fail, this.id, P.encodeReason(reason, detail));
		this.session.forget(this.id);
	}

	destroy(reason: number, detail = '', notify = true): void {
		if (this.state === 'closed') return;
		this.state = 'closed';
		this.release();
		this.abort.abort();
		if (notify) this.session.send(P.Type.Close, this.id, P.encodeReason(reason, detail));
		this.socket?.destroy();
		this.session.forget(this.id);
	}
}

function sameAddress(a: string, b: string): boolean {
	const strip = (value: string) => value.replace(/^::ffff:/i, '').toLowerCase();
	return strip(a) === strip(b);
}

/** One DNS query. */
class ResolveStream implements Stream {
	private done = false;
	constructor(private readonly session: Session, readonly id: number) {}

	async start(query: { rrtype: number; name: string }): Promise<void> {
		const gateway = this.session.gateway;
		try {
			const result = await withTimeout(gateway.resolveRecords(query.rrtype, query.name, this.session), this.session.limits.resolveTimeoutMs, `resolve ${query.name}`);
			if (this.done) return;
			this.session.send(P.Type.Resolved, this.id, JSON.stringify(result));
		} catch (error) {
			if (this.done) return;
			/* a DNS error keeps its own code (ENODATA, ESERVFAIL, ECONNREFUSED...) in front of the message, for the client to read */
			const code = (error as { code?: string } | null)?.code ?? '';
			this.session.send(P.Type.Fail, this.id, P.encodeReason(reasonOf(error), `${code} ${messageOf(error)}`.trim()));
		} finally {
			this.done = true;
			this.session.forget(this.id);
		}
	}

	onFrame(): void {}

	destroy(): void {
		this.done = true;
		this.session.forget(this.id);
	}
}

class Session {
	readonly id = randomBytes(6).toString('hex');
	private readonly streams = new Map<number, Stream>();
	private resolves = 0;
	/** Names this session has a lookup outstanding for, with how many callers wait on each: the quota counts names, not callers (a pool of twelve connections to one name is one lookup). */
	private readonly lookupNames = new Map<string, number>();
	private bucket: number;
	private bucketAt = Date.now();
	private readonly drainWaiters: Array<() => void> = [];
	private drainTimer: ReturnType<typeof setInterval> | null = null;
	private alive = true;
	private closed = false;
	private pingTimer: ReturnType<typeof setInterval>;

	constructor(readonly gateway: GatewayImpl, private readonly ws: WebSocket, readonly limits: Limits) {
		this.bucket = limits.connectBurst;
		ws.on('message', (data, isBinary) => this.onMessage(data, isBinary));
		ws.on('close', () => this.close());
		ws.on('error', () => this.close());
		ws.on('pong', () => { this.alive = true; });
		this.pingTimer = setInterval(() => {
			if (!this.alive) return void ws.terminate();
			this.alive = false;
			try { ws.ping(); } catch { /* the socket is going away */ }
		}, 25_000);
		this.pingTimer.unref();
		const welcome: P.Welcome = {
			version: 1,
			session: this.id,
			window: limits.window,
			maxFrame: limits.maxFrame,
			maxStreams: limits.maxStreamsPerSession,
			features: ['tcp', 'dns'],
			policy: gateway.policySummary(),
			publicBase: null,
		};
		this.send(P.Type.Welcome, 0, JSON.stringify(welcome));
	}

	send(type: number, stream: number, payload?: Uint8Array | string): void {
		if (this.closed || this.ws.readyState !== WebSocket.OPEN) return;
		try {
			this.ws.send(P.encodeFrame(type, stream, payload), { binary: true });
		} catch {
			this.close();
			return;
		}
		/* streams stop reading their sockets when the queue passes wsHighWater; control frames (replies) do not, so a hard bound too */
		if (this.ws.bufferedAmount > this.limits.wsHighWater * 16) {
			this.gateway.log({ event: 'session-closed', session: this.id, reason: 'the client does not read' });
			this.close();
		}
	}

	forget(id: number): void {
		this.streams.delete(id);
	}

	takeLookup(key: string): boolean {
		const callers = this.lookupNames.get(key);
		if (callers === undefined && this.lookupNames.size >= this.limits.maxLookupsPerSession) return false;
		this.lookupNames.set(key, (callers ?? 0) + 1);
		return true;
	}

	doneLookup(key: string): void {
		const callers = this.lookupNames.get(key);
		if (callers === undefined) return;
		if (callers <= 1) this.lookupNames.delete(key);
		else this.lookupNames.set(key, callers - 1);
	}

	/** The WebSocket's own send queue is longer than it should be: the container, or the link to it, is slower than the sockets. */
	congested(): boolean {
		return this.ws.bufferedAmount > this.limits.wsHighWater;
	}

	/** Runs `resume` once the send queue is short again. */
	whenDrained(resume: () => void): void {
		this.drainWaiters.push(resume);
		if (this.drainTimer !== null) return;
		this.drainTimer = setInterval(() => {
			if (this.closed) return this.stopDraining();
			if (this.congested()) return;
			this.stopDraining();
			for (const waiter of this.drainWaiters.splice(0)) waiter();
		}, 5);
	}

	private stopDraining(): void {
		if (this.drainTimer !== null) clearInterval(this.drainTimer);
		this.drainTimer = null;
		if (this.closed) this.drainWaiters.length = 0;
	}

	/** The client broke the protocol on this stream: close the stream, and the session when it was the session's own framing. */
	violation(id: number, detail: string): void {
		this.gateway.log({ event: 'violation', session: this.id, stream: id, detail });
		const stream = this.streams.get(id);
		if (stream !== undefined) stream.destroy(P.Reason.Protocol, detail, true);
		else this.send(P.Type.Close, id, P.encodeReason(P.Reason.Protocol, detail));
	}

	private takeConnect(): boolean {
		const now = Date.now();
		this.bucket = Math.min(this.limits.connectBurst, this.bucket + ((now - this.bucketAt) / 1000) * this.limits.connectsPerSecond);
		this.bucketAt = now;
		if (this.bucket < 1) return false;
		this.bucket -= 1;
		return true;
	}

	private onMessage(data: RawData, isBinary: boolean): void {
		if (!isBinary) return void this.ws.close(1003, 'binary frames only');
		const bytes = Array.isArray(data) ? Buffer.concat(data) : data instanceof ArrayBuffer ? new Uint8Array(data) : data;
		const frame = P.decodeFrame(bytes);
		if (frame === null) return void this.ws.close(1002, 'short frame');
		try {
			this.dispatch(frame);
		} catch (error) {
			this.gateway.log({ event: 'error', session: this.id, detail: messageOf(error) });
			this.violation(frame.stream, 'internal error');
		}
	}

	private dispatch(frame: P.Frame): void {
		const existing = this.streams.get(frame.stream);
		if (existing !== undefined) return existing.onFrame(frame);
		switch (frame.type) {
			case P.Type.Connect: {
				if (frame.stream === 0 || frame.stream % 2 !== 0) return this.violation(frame.stream, 'client streams have even ids');
				if (this.streams.size >= this.limits.maxStreamsPerSession) return this.refuse(frame.stream, P.Reason.Limit, 'too many streams in this session');
				if (!this.takeConnect()) return this.refuse(frame.stream, P.Reason.Limit, 'too many connections per second');
				const request = P.decodeConnect(frame.payload);
				if (request === null || request.host === '' || request.host.length > 253 || /[\u0000- \u007f/\\@#?]/.test(request.host) || isNumericSpelling(request.host.replace(/^\[|\]$/g, ''))) return this.refuse(frame.stream, P.Reason.BadRequest, 'invalid CONNECT');
				const stream = new TcpStream(this, frame.stream, request);
				this.streams.set(frame.stream, stream);
				void stream.start();
				return;
			}
			case P.Type.Resolve: {
				if (frame.stream === 0 || frame.stream % 2 !== 0) return this.violation(frame.stream, 'client streams have even ids');
				if (this.streams.size >= this.limits.maxStreamsPerSession || this.resolves >= this.limits.maxResolves) return this.refuse(frame.stream, P.Reason.Limit, 'too many queries');
				const query = P.decodeResolve(frame.payload);
				if (query === null || !validQueryName(query.name) || !RESOLVABLE.has(query.rrtype)) {
					return this.refuse(frame.stream, query !== null && validQueryName(query.name) && !RESOLVABLE.has(query.rrtype) ? P.Reason.Unsupported : P.Reason.BadRequest, 'invalid or unsupported RESOLVE');
				}
				const stream = new ResolveStream(this, frame.stream);
				this.streams.set(frame.stream, stream);
				this.resolves++;
				void stream.start(query).finally(() => { this.resolves--; });
				return;
			}
			case P.Type.Close:
			case P.Type.End:
			case P.Type.Credit:
			case P.Type.Data:
				// a frame for a stream that is already gone (it crossed our CLOSE on the wire): ignore
				return;
			default:
				return this.refuse(frame.stream, P.Reason.Unsupported, `frame type 0x${frame.type.toString(16)} is not supported`);
		}
	}

	private refuse(stream: number, reason: number, detail: string): void {
		this.send(P.Type.Fail, stream, P.encodeReason(reason, detail));
	}

	streamCount(): number {
		return this.streams.size;
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		clearInterval(this.pingTimer);
		this.stopDraining();
		for (const stream of [...this.streams.values()]) stream.destroy(P.Reason.Voluntary, '', false);
		this.streams.clear();
		this.gateway.dropSession(this);
		try { this.ws.close(); } catch { /* already closed */ }
		this.ws.terminate();
	}
}

class GatewayImpl implements Gateway {
	readonly token: string;
	readonly path: string;
	readonly policy: Policy;
	readonly limits: Limits;
	private readonly access: AccessOptions;
	private readonly sessions = new Set<Session>();
	private readonly upstream = new Map<string, number>();
	private upstreamTotal = 0;
	private readonly lookupGate: Gate;
	private readonly lookupCache = new Map<string, { at: number; value?: Candidate[]; error?: unknown }>();
	private readonly lookupsInFlight = new Map<string, Promise<Candidate[]>>();
	private pendingUpgrades = 0;
	private readonly errorDetail: 'full' | 'generic';
	private readonly hooks: NonNullable<GatewayOptions['hooks']>;
	private readonly wss: WebSocketServer;
	private readonly logger: (event: Record<string, unknown>) => void;

	constructor(options: GatewayOptions) {
		if (options.token !== undefined && !TOKEN_PATTERN.test(options.token)) {
			throw new Error('the gateway token must be at least 22 characters from A-Z a-z 0-9 and !#$%&\'*+-.^_`|~ (it travels as a WebSocket subprotocol; base64url is fine, plain base64 is not): `openssl rand -base64 32 | tr "+/" "-_" | tr -d "="` makes one');
		}
		this.token = options.token ?? newToken();
		this.path = (options.path ?? '/__owc/gateway').replace(/\/+$/, '');
		this.policy = new Policy(options.policy);
		this.limits = { ...DEFAULT_LIMITS, ...options.limits };
		this.lookupGate = new Gate(this.limits.maxLookupsRunning, this.limits.maxLookupsWaiting);
		this.access = options.access ?? {};
		this.errorDetail = options.errorDetail ?? 'full';
		this.hooks = options.hooks ?? {};
		this.logger = options.log ?? (() => {});
		this.wss = new WebSocketServer({ noServer: true, maxPayload: this.limits.maxFrame + 64, perMessageDeflate: false, handleProtocols: (protocols) => (protocols.has(P.SUBPROTOCOL) ? P.SUBPROTOCOL : false) });
	}

	log(event: Record<string, unknown>): void {
		try { this.logger(event); } catch { /* a logger must not break the gateway */ }
	}

	policySummary(): P.Welcome['policy'] {
		return this.policy.summary();
	}

	describe(): Record<string, unknown> {
		return { enabled: true, version: 1, ws: this.path, subprotocol: P.SUBPROTOCOL, tokenSubprotocolPrefix: P.TOKEN_SUBPROTOCOL_PREFIX, window: this.limits.window, aliases: [...this.policy.aliases.keys()] };
	}

	stats(): { sessions: number; streams: number; upstream: number } {
		let streams = 0;
		for (const session of this.sessions) streams += session.streamCount();
		return { sessions: this.sessions.size, streams, upstream: this.upstreamTotal };
	}

	dropSession(session: Session): void {
		this.sessions.delete(session);
	}

	dialSocket(options: net.NetConnectOpts): net.Socket {
		return (this.hooks.connect ?? net.connect)(options);
	}

	/** The text of a refusal as the container may see it. */
	detail(full: string, generic: string): string {
		return this.errorDetail === 'full' ? full : generic;
	}

	/** Takes one upstream socket slot for `destination`; false when the gateway or the destination is at its cap. */
	reserve(destination: string): boolean {
		const per = this.upstream.get(destination) ?? 0;
		if (this.upstreamTotal >= this.limits.maxUpstreamSockets || per >= this.limits.maxPerDestination) return false;
		this.upstream.set(destination, per + 1);
		this.upstreamTotal++;
		return true;
	}

	unreserve(destination: string): void {
		const per = this.upstream.get(destination) ?? 0;
		if (per <= 1) this.upstream.delete(destination);
		else this.upstream.set(destination, per - 1);
		this.upstreamTotal = Math.max(0, this.upstreamTotal - 1);
	}

	/**
	 * The addresses the host's resolver gives `host`. Lookups run a few at a time and the rest wait (a pool of ten connections to one
	 * name must not fail because four lookups were running); a lookup that is already running for the same name is shared, and an answer
	 * is remembered for 30 s (a failure for 5 s). The slot is held until the lookup really ends, so a lookup the caller gave up on still
	 * counts against the limit instead of piling up behind libuv's four threads.
	 */
	private lookupNames(host: string, family: 0 | 4 | 6, deadline: number, owner: Session): Promise<Candidate[]> {
		const key = `${family}:${host.toLowerCase()}`;
		const now = Date.now();
		const hit = this.lookupCache.get(key);
		if (hit !== undefined && now - hit.at < (hit.error !== undefined ? 5_000 : 30_000)) return hit.error !== undefined ? Promise.reject(hit.error) : Promise.resolve(hit.value as Candidate[]);
		let pending = this.lookupsInFlight.get(key);
		if (pending === undefined) {
			pending = this.lookupGate.run(() => (this.hooks.lookup ?? dns.promises.lookup)(host, { all: true, verbatim: true, family }), deadline, owner).then((found) => {
				const value = found.map((entry) => ({ address: entry.address, family: (entry.family === 6 ? 6 : 4) as 4 | 6 }));
				this.remember(key, { at: Date.now(), value });
				return value;
			}, (error: unknown) => {
				const code = (error as { code?: string } | null)?.code;
				if (code === 'ENOTFOUND' || code === 'ENODATA') this.remember(key, { at: Date.now(), error });
				throw error;
			}).finally(() => { this.lookupsInFlight.delete(key); });
			this.lookupsInFlight.set(key, pending);
		}
		return pending;
	}

	private remember(key: string, entry: { at: number; value?: Candidate[]; error?: unknown }): void {
		this.lookupCache.set(key, entry);
		if (this.lookupCache.size > 512) this.lookupCache.delete(this.lookupCache.keys().next().value as string);
	}

	/** The candidates a connect to `host` may try: a literal, the policy's own alias, or whatever the host's resolver answers. */
	async resolveForConnect(host: string, family: 0 | 4 | 6, session: Session): Promise<Candidate[]> {
		const literal = net.isIP(host.replace(/^\[|\]$/g, ''));
		if (literal !== 0) return [{ address: host.replace(/^\[|\]$/g, ''), family: literal === 6 ? 6 : 4 }];
		const alias = this.policy.alias(host);
		if (alias !== undefined) return [{ address: alias, family: net.isIP(alias) === 6 ? 6 : 4 }];
		return this.lookupCounted(host, family, session);
	}

	/** A name lookup for `session`: it counts against the session's share until it really ends, not until the caller gives up. */
	private lookupCounted(host: string, family: 0 | 4 | 6, session: Session): Promise<Candidate[]> {
		const key = `${family}:${host.toLowerCase()}`;
		if (!session.takeLookup(key)) return Promise.reject(Object.assign(new Error('too many name lookups outstanding in this session'), { code: 'EAI_AGAIN' }));
		const lookup = this.lookupNames(host, family, Date.now() + session.limits.resolveTimeoutMs, session);
		const settled = () => session.doneLookup(key);
		lookup.then(settled, settled);
		return withTimeout(lookup, session.limits.resolveTimeoutMs, `lookup ${host}`);
	}

	/** The answer to a RESOLVE: addresses (type 0, only those the policy would let a connect reach) or the records of one DNS type. */
	async resolveRecords(rrtype: number, name: string, session: Session): Promise<unknown> {
		if (rrtype === 0) {
			const literal = net.isIP(name);
			const alias = this.policy.alias(name);
			const found: Candidate[] = literal !== 0
				? [{ address: name, family: literal === 6 ? 6 : 4 }]
				: alias !== undefined
					? [{ address: alias, family: net.isIP(alias) === 6 ? 6 : 4 }]
					: await this.lookupCounted(name, 0, session);
			/* `loopback`: the name means 127.0.0.1 (lvh.me); it is said as a fact about the name and shows nothing of the operator's network */
			const loopback = alias === undefined && found.some((candidate) => classifyAddress(candidate.address) === 'loopback');
			return { addresses: found.filter((candidate) => this.policy.visible(name, candidate.address)), alias: alias !== undefined, loopback };
		}
		const resolver = dns.promises;
		/* address records are filtered like a lookup is: the container is not shown addresses the policy would not let it reach */
		const visible = (records: string[]): string[] => records.filter((address) => this.policy.visible(name, address));
		switch (rrtype) {
			case 1: return { records: visible(await resolver.resolve4(name)) };
			case 28: return { records: visible(await resolver.resolve6(name)) };
			case 5: return { records: await resolver.resolveCname(name) };
			case 15: return { records: await resolver.resolveMx(name) };
			case 2: return { records: await resolver.resolveNs(name) };
			case 12: return { records: await resolver.resolvePtr(name) };
			case 6: return { records: await resolver.resolveSoa(name) };
			case 33: return { records: await resolver.resolveSrv(name) };
			case 16: return { records: await resolver.resolveTxt(name) };
			case 35: return { records: await resolver.resolveNaptr(name) };
			case 257: return { records: await resolver.resolveCaa(name) };
			default: throw Object.assign(new Error(`record type ${rrtype} is not supported`), { code: 'ENOTIMP' });
		}
	}

	handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): boolean {
		if (pathOf(request.url) !== this.path) return false;
		if (typeof request.socket.localPort === 'number') this.policy.denyOwnPort(request.socket.localPort);
		const deny = (status: number, reason: string): boolean => {
			this.log({ event: 'upgrade-refused', status, reason });
			socket.write(`HTTP/1.1 ${status} ${status === 421 ? 'Misdirected Request' : status === 401 ? 'Unauthorized' : status === 503 ? 'Service Unavailable' : 'Forbidden'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
			socket.destroy();
			return true;
		};
		const access = checkRequest(request.headers, this.access, request.socket.remoteAddress);
		if (!access.ok) return deny(access.status, access.reason);
		const offered = String(request.headers['sec-websocket-protocol'] ?? '').split(',').map((entry) => entry.trim()).filter(Boolean);
		const token = offered.find((entry) => entry.startsWith(P.TOKEN_SUBPROTOCOL_PREFIX))?.slice(P.TOKEN_SUBPROTOCOL_PREFIX.length);
		if (!offered.includes(P.SUBPROTOCOL)) return deny(400, 'subprotocol');
		if (!tokenMatches(token, this.token)) return deny(401, 'token');
		if (this.sessions.size >= this.limits.maxSessions || this.pendingUpgrades >= this.limits.maxPendingUpgrades) return deny(503, 'too many sessions');
		this.pendingUpgrades++;
		let counted = true;
		const settled = () => { if (counted) { counted = false; this.pendingUpgrades--; } };
		socket.once('close', settled); // a handshake that fails never calls back
		this.wss.handleUpgrade(request, socket as never, head, (ws) => {
			settled();
			const session = new Session(this, ws, this.limits);
			this.sessions.add(session);
			this.log({ event: 'session', session: session.id, origin: request.headers.origin ?? null });
		});
		return true;
	}

	handleRequest(request: IncomingMessage, response: ServerResponse): boolean {
		if (pathOf(request.url) !== this.path + '/info') return false;
		if (typeof request.socket.localPort === 'number') this.policy.denyOwnPort(request.socket.localPort);
		const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin', 'Content-Type': 'application/json' };
		const access = checkRequest(request.headers, this.access, request.socket.remoteAddress);
		if (request.method !== 'GET' || !access.ok) {
			response.writeHead(access.ok ? 405 : access.status, headers);
			response.end(JSON.stringify({ error: access.ok ? 'method not allowed' : access.reason }));
			return true;
		}
		response.writeHead(200, headers);
		response.end(JSON.stringify({ ...this.describe(), token: this.token }));
		return true;
	}

	async close(): Promise<void> {
		for (const session of [...this.sessions]) session.close();
		await new Promise<void>((resolve) => this.wss.close(() => resolve()));
	}
}

export function createGateway(options: GatewayOptions = {}): Gateway {
	return new GatewayImpl(options);
}
