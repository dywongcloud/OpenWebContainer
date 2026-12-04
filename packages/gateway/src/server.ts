/**
 * The gateway server: one authenticated WebSocket per container, many streams on it (see protocol.ts).
 *
 * What it does for a container: opens real TCP connections (after the policy has judged the ADDRESSES a name resolved to, and
 * connecting to the address it approved, never to the name again), answers DNS queries with the host's own resolver, exposes
 * servers the container started behind gateway-minted loopback ports and `<label>.localhost` Host names, and answers both a buffered
 * HTTP fetch endpoint and one streaming HTTP exchange per FETCH/FETCH_HEAD wire stream. Every stream enforces flow control so a slow
 * reader stalls only its own stream.
 *
 * What it refuses, in order: a Host header it does not serve (DNS rebinding), an Origin that is not the page's own (cross-site
 * WebSocket hijacking), a missing or wrong token, a session beyond the cap; then per stream: a destination the policy does not allow,
 * more streams than the session may hold, more connects per second than the budget, more bytes in flight than the window granted.
 * The `.localhost` namespace is classified BEFORE the control path is considered: control routes only answer on exact loopback names.
 *
 * It does not terminate TLS: bytes of an https or database-over-TLS connection pass through as the container's TLS engine wrote them.
 */
import { randomBytes } from 'node:crypto';
import dns from 'node:dns';
import type { IncomingMessage, ServerResponse } from 'node:http';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import { WebSocketServer, WebSocket, type RawData } from 'ws';
import { type AccessOptions, checkRequest, DEFAULT_ALLOWED_HOSTS, isLoopbackPeer, newToken, parseHostHeader, tokenMatches } from './access.js';
import { executeFetch, type FetchDeps } from './fetch.js';
import { FetchStream, type FetchSession } from './fetch-stream.js';
import { CreditBatcher, InboundRegistry, InboundStream, RelayStream, type InboundSession, type PublicBase, type RelayDeps } from './inbound.js';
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
	/** Exposures one session, and the whole gateway, may hold. */
	maxExposuresPerSession: number;
	maxExposuresTotal: number;
	/** Accepted inbound sockets one session, and the whole gateway, may relay at once (also bounded by maxStreamsPerSession). */
	maxInboundPerSession: number;
	maxInboundTotal: number;
	/** Half-open relay timeout and the streaming fetch exchange's own bounds. */
	acceptTimeoutMs: number;
	halfOpenTimeoutMs: number;
	/** Live FETCH streams one session may hold, the largest request body each may buffer, and the deadline for a request body that never sends END. */
	maxFetchStreamsPerSession: number;
	maxFetchBodyBytes: number;
	fetchRequestTimeoutMs: number;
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
	maxExposuresPerSession: 8,
	maxExposuresTotal: 32,
	maxInboundPerSession: 64,
	maxInboundTotal: 256,
	acceptTimeoutMs: 10_000,
	halfOpenTimeoutMs: 30_000,
	maxFetchStreamsPerSession: 8,
	maxFetchBodyBytes: P.MAX_FETCH_BODY_BYTES,
	fetchRequestTimeoutMs: 300_000,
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
	/** Handles `GET <path>/info` and `POST <path>/fetch`; returns false (touching nothing) for any other request. */
	handleRequest(request: IncomingMessage, response: ServerResponse): boolean;
	/** What the info endpoint answers (without the token). */
	describe(publicBase?: PublicBase): Record<string, unknown>;
	stats(): { sessions: number; streams: number; upstream: number; exposures: number };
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

const MAX_FETCH_JSON_BYTES = P.MAX_FETCH_JSON_BYTES;
const FETCH_TOKEN_HEADER = 'x-owc-gateway-token';
const HTTP_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function reasonOf(error: unknown): number {
	const code = (error as { code?: string } | null)?.code;
	return (code !== undefined && TCP_REASON_BY_CODE[code]) || P.Reason.NetworkError;
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function coded(code: string, message: string): Error {
	return Object.assign(new Error(message), { code });
}

function exposureReason(error: unknown): number {
	const code = (error as { code?: string } | null)?.code;
	if (code === 'EPOLICY' || code === 'EACCES') return P.Reason.Policy;
	if (code === 'ENOBUFS') return P.Reason.Limit;
	if (code === 'ENOTFOUND') return P.Reason.NotFound;
	return reasonOf(error);
}

function statusForFetchError(error: unknown): number {
	const code = (error as { code?: string } | null)?.code;
	if (code === 'EINVAL') return 400;
	if (code === 'EPOLICY' || code === 'EACCES') return 403;
	if (code === 'ENOBUFS') return 413;
	if (code === 'ETIMEDOUT') return 504;
	return 502;
}

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout>;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(Object.assign(new Error(`${what} timed out after ${ms} ms`), { code: 'ETIMEDOUT' })), ms);
	});
	return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * A DNS lookup is not cancellable at the libuv layer. Race it against its deadline and the
 * caller's signal INSIDE the Gate task: the returned promise always settles, so `Gate.run`'s
 * `finally` hands the slot back, `lookupsInFlight` drops the key, and the session's per-name
 * count is released. The resolver promise keeps running for nobody, but its eventual rejection
 * is observed by Promise.race and never becomes an unhandled rejection.
 */
function withLookupDeadline<T>(promise: Promise<T>, signal: AbortSignal | undefined, ms: number, what: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout>;
	let onAbort: (() => void) | null = null;
	const raced = new Promise<T>((resolve, reject) => {
		const timeout = new Promise<never>((_, fail) => {
			timer = setTimeout(() => fail(Object.assign(new Error(`${what} timed out after ${ms} ms`), { code: 'ETIMEDOUT' })), ms);
			timer.unref();
		});
		const aborted = new Promise<never>((_, fail) => {
			if (signal === undefined) return;
			onAbort = () => fail(Object.assign(new Error(`${what} was cancelled`), { code: 'ECONNRESET' }));
			if (signal.aborted) onAbort();
			else signal.addEventListener('abort', onAbort, { once: true });
		});
		void Promise.race([promise, timeout, aborted]).then(resolve, reject);
	});
	return raced.finally(() => {
		clearTimeout(timer);
		if (signal !== undefined && onAbort !== null) signal.removeEventListener('abort', onAbort);
	});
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

export interface Stream {
	/** A frame the client sent for this stream. */
	onFrame(frame: P.Frame): void;
	/** Tears the stream down. `notify` sends CLOSE to the client first. */
	destroy(reason: number, detail?: string, notify?: boolean): void;
}

/** The bit of a session a counted name lookup needs; a fetch endpoint uses a per-request owner, not a global. */
interface LookupOwner {
	readonly limits: { readonly resolveTimeoutMs: number };
	takeLookup(key: string): boolean;
	doneLookup(key: string): void;
}

class TcpStream implements Stream {
	private socket: net.Socket | null = null;
	private readonly relay: RelayStream;
	private readonly abort = new AbortController();
	private slot: string | null = null;

	constructor(private readonly session: Session, readonly id: number, private readonly request: { host: string; port: number; family: 0 | 4 | 6 }) {
		this.relay = new RelayStream(session.relayDeps(), id, new CreditBatcher((bytes) => session.send(P.Type.Credit, id, P.encodeCredit(bytes))), { onRelease: () => this.release() });
	}

	/** Read through a method: the state changes while start() awaits, and the compiler would narrow a field read. */
	private isClosed(): boolean {
		return this.relay.isClosed();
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
		const socket = this.socket;
		if (socket === null) return this.fail(P.Reason.NetworkError, 'the dial produced no socket');
		gateway.log({ event: 'connect', session: this.session.id, host, port, address: socket.remoteAddress });
		this.relay.attach(socket, true);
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
		this.relay.onFrame(frame);
	}

	private release(): void {
		if (this.slot === null) return;
		this.session.gateway.unreserve(this.slot);
		this.slot = null;
	}

	private fail(reason: number, detail: string): void {
		if (this.relay.isClosed()) return;
		this.abort.abort();
		this.relay.fail(reason, detail);
	}

	destroy(reason: number, detail = '', notify = true): void {
		if (this.relay.isClosed()) return;
		this.abort.abort();
		this.relay.destroy(reason, detail, notify);
		this.socket?.destroy();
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

class Session implements InboundSession, FetchSession {
	readonly id = randomBytes(6).toString('hex');
	private readonly streams = new Map<number, Stream>();
	private readonly exposureStreams = new Map<number, number>();
	private fetches = 0;
	private nextServerId = 1;
	private resolves = 0;
	/** Names this session has a lookup outstanding for, with how many callers wait on each: the quota counts names, not callers (a pool of twelve connections to one name is one lookup). */
	private readonly lookupNames = new Map<string, number>();
	private bucket: number;
	private bucketAt = Date.now();
	private readonly drainWaiters: Array<() => void> = [];
	private drainTimer: ReturnType<typeof setInterval> | null = null;
	private alive = true;
	private closedFlag = false;
	private pingTimer: ReturnType<typeof setInterval>;

	constructor(readonly gateway: GatewayImpl, private readonly ws: WebSocket, readonly limits: Limits, readonly publicBase: PublicBase, private readonly inbound: InboundRegistry) {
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
			features: ['tcp', 'dns', 'inbound', 'fetch'],
			policy: gateway.policySummary(),
			publicBase: this.publicBase,
		};
		this.send(P.Type.Welcome, 0, JSON.stringify(welcome));
	}

	get closed(): boolean {
		return this.closedFlag;
	}

	send(type: number, stream: number, payload?: Uint8Array | string): void {
		if (this.closedFlag || this.ws.readyState !== WebSocket.OPEN) return;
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
			if (this.closedFlag) return this.stopDraining();
			if (this.congested()) return;
			this.stopDraining();
			for (const waiter of this.drainWaiters.splice(0)) waiter();
		}, 5);
	}

	private stopDraining(): void {
		if (this.drainTimer !== null) clearInterval(this.drainTimer);
		this.drainTimer = null;
		if (this.closedFlag) this.drainWaiters.length = 0;
	}

	/** The client broke the protocol on this stream: close the stream, and the session when it was the session's own framing. */
	violation(id: number, detail: string): void {
		this.gateway.log({ event: 'violation', session: this.id, stream: id, detail });
		const stream = this.streams.get(id);
		if (stream !== undefined) stream.destroy(P.Reason.Protocol, detail, true);
		else this.send(P.Type.Close, id, P.encodeReason(P.Reason.Protocol, detail));
	}

	relayDeps(): RelayDeps {
		return {
			limits: this.limits,
			send: (type, stream, payload) => this.send(type, stream, payload),
			violation: (stream, detail) => this.violation(stream, detail),
			forget: (stream) => this.forget(stream),
			congested: () => this.congested(),
			whenDrained: (resume) => this.whenDrained(resume),
			mapError: (error) => ({ reason: reasonOf(error), detail: messageOf(error) }),
			log: (event) => this.gateway.log(event),
		};
	}

	log(event: Record<string, unknown>): void {
		this.gateway.log(event);
	}

	/** The policy-judged fetch kernel with THIS session's lookup owner: no per-request global state. */
	fetchDeps(): FetchDeps {
		return {
			policy: this.gateway.policy,
			resolveForConnect: (host, family, _session, signal) => this.gateway.resolveForConnect(host, family, this, signal),
			limits: { maxFrame: this.limits.maxFrame, connectTimeoutMs: this.limits.connectTimeoutMs },
			log: (event) => this.gateway.log(event),
		};
	}

	/** Counted in dispatch, released exactly once by the FetchStream on every terminal path. */
	releaseFetch(): void {
		this.fetches = Math.max(0, this.fetches - 1);
	}

	/** The next unused odd id. Odd stream ids count against maxStreamsPerSession like client streams do. */
	allocateServerStream(): number {
		if (this.streams.size >= this.limits.maxStreamsPerSession) throw coded('ENOBUFS', 'too many streams in this session');
		let id = this.nextServerId;
		while (id <= 0xfffffffd && this.streams.has(id)) id += 2;
		if (id > 0xfffffffd) throw coded('ENOBUFS', 'server stream ids are exhausted');
		this.nextServerId = id + 2;
		return id;
	}

	openInbound(id: number, socket: net.Socket, meta: P.InboundOpen, onDone: () => void, initial?: Buffer): Stream | null {
		if (this.closedFlag || this.streams.has(id)) {
			socket.destroy();
			onDone();
			return null;
		}
		const stream = new InboundStream(this.relayDeps(), this, id, socket, meta, onDone);
		this.streams.set(id, stream);
		if (initial !== undefined && initial.length > 0) stream.push(initial);
		stream.start();
		return stream;
	}

	reserveExposure(stream: number, id: number): void {
		this.exposureStreams.set(stream, id);
	}

	releaseExposure(stream: number): void {
		this.exposureStreams.delete(stream);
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
				void stream.start().catch((error: unknown) => {
					this.gateway.log({ event: 'error', session: this.id, detail: messageOf(error) });
					stream.destroy(P.Reason.NetworkError, 'connect failed', true);
				});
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
				void stream.start(query).catch((error: unknown) => {
					this.gateway.log({ event: 'error', session: this.id, detail: messageOf(error) });
				}).finally(() => { this.resolves--; });
				return;
			}
			case P.Type.Fetch: {
				if (frame.stream === 0 || frame.stream % 2 !== 0) return this.violation(frame.stream, 'client streams have even ids');
				if (this.streams.size >= this.limits.maxStreamsPerSession) return this.refuse(frame.stream, P.Reason.Limit, 'too many streams in this session');
				if (this.fetches >= this.limits.maxFetchStreamsPerSession) return this.refuse(frame.stream, P.Reason.Limit, 'too many streaming fetches in this session');
				const request = P.decodeFetchRequest(frame.payload);
				if (request === null) return this.refuse(frame.stream, P.Reason.BadRequest, 'invalid FETCH');
				const stream = new FetchStream(this, frame.stream);
				this.streams.set(frame.stream, stream);
				this.fetches++;
				stream.start(request);
				return;
			}
			case P.Type.Expose: {
				if (frame.stream === 0 || frame.stream % 2 !== 0) return this.violation(frame.stream, 'client streams have even ids');
				if (this.exposureStreams.has(frame.stream)) return this.refuse(frame.stream, P.Reason.BadRequest, 'this control stream already owns an exposure');
				let request: P.ExposeRequest;
				try { request = P.json<P.ExposeRequest>(frame.payload); } catch { return this.refuse(frame.stream, P.Reason.BadRequest, 'invalid EXPOSE'); }
				let exposureId: number;
				try {
					exposureId = this.inbound.expose(this, frame.stream, request);
				} catch (error) {
					return this.send(P.Type.Fail, frame.stream, P.encodeReason(exposureReason(error), messageOf(error)));
				}
				this.reserveExposure(frame.stream, exposureId);
				void this.inbound.whenListening(exposureId).then((ready) => {
					this.send(P.Type.Exposed, frame.stream, JSON.stringify(ready));
				}, (error: unknown) => {
					this.releaseExposure(frame.stream);
					this.send(P.Type.Fail, frame.stream, P.encodeReason(reasonOf(error), messageOf(error)));
				}).catch(() => { /* a reply that could not be encoded is already logged by the session */ });
				return;
			}
			case P.Type.Unexpose: {
				if (frame.stream === 0 || frame.stream % 2 !== 0) return this.violation(frame.stream, 'client streams have even ids');
				const id = P.decodeExposureId(frame.payload);
				if (id === null) return this.refuse(frame.stream, P.Reason.BadRequest, 'invalid UNEXPOSE');
				if (this.exposureStreams.get(frame.stream) !== id) return this.send(P.Type.Close, frame.stream, P.encodeReason(P.Reason.NotFound, 'exposure not found on this control stream'));
				try {
					this.inbound.unexpose(this, frame.stream, id);
					this.releaseExposure(frame.stream);
					this.send(P.Type.Close, frame.stream, P.encodeReason(P.Reason.Ok, ''));
				} catch {
					this.send(P.Type.Close, frame.stream, P.encodeReason(P.Reason.NotFound, 'exposure not found'));
				}
				return;
			}
			case P.Type.Accept:
				/* a stray ACCEPT crossed a stream that already timed out or closed: ignore it, never open a stream */
				return;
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
		if (this.closedFlag) return;
		this.closedFlag = true;
		clearInterval(this.pingTimer);
		this.stopDraining();
		for (const stream of [...this.streams.values()]) stream.destroy(P.Reason.Voluntary, '', false);
		this.streams.clear();
		this.exposureStreams.clear();
		this.inbound.closeSession(this);
		this.gateway.dropSession(this);
		try { this.ws.close(); } catch { /* already closed */ }
		this.ws.terminate();
	}
}

/** Reads the whole body but keeps at most `limit` bytes: an oversized request is drained, then refused with a writable response. */
async function readBounded(request: IncomingMessage, limit: number): Promise<Buffer | null> {
	const chunks: Buffer[] = [];
	let total = 0;
	let oversized = false;
	for await (const chunk of request) {
		const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
		total += buffer.length;
		if (total > limit) { oversized = true; continue; }
		chunks.push(buffer);
	}
	return oversized ? null : Buffer.concat(chunks);
}

function decodeBase64(text: string, maxBytes: number): Uint8Array {
	if (text === '') return new Uint8Array(0);
	if (text.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(text)) throw coded('EINVAL', 'invalid bodyBase64');
	const buffer = Buffer.from(text, 'base64');
	if (buffer.length > maxBytes) throw coded('ENOBUFS', 'request body too large');
	return new Uint8Array(buffer);
}

function parseFetchBody(payload: unknown, maxBytes: number): { request: P.FetchRequest; body: Uint8Array } {
	if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) throw coded('EINVAL', 'invalid JSON body');
	const value = payload as Record<string, unknown>;
	const method = value.method;
	const url = value.url;
	const headers = value.headers;
	const bodyBase64 = value.bodyBase64;
	const redirect = value.redirect;
	if (typeof method !== 'string' || !HTTP_TOKEN.test(method)) throw coded('EINVAL', 'invalid method');
	if (typeof url !== 'string' || url.length === 0 || url.length > 1024 * 1024 || /[\r\n\0]/.test(url)) throw coded('EINVAL', 'invalid url');
	if (!Array.isArray(headers)) throw coded('EINVAL', 'invalid headers');
	const pairs: Array<[string, string]> = [];
	for (const entry of headers) {
		if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string' || typeof entry[1] !== 'string') throw coded('EINVAL', 'invalid header pair');
		if (!HTTP_TOKEN.test(entry[0]) || /[\r\n\0]/.test(entry[1])) throw coded('EINVAL', 'invalid header pair');
		pairs.push([entry[0], entry[1]]);
	}
	if (typeof bodyBase64 !== 'string') throw coded('EINVAL', 'invalid bodyBase64');
	const body = decodeBase64(bodyBase64, Math.min(maxBytes, P.MAX_FETCH_BODY_BYTES));
	const mode = redirect === undefined ? 'manual' : redirect === 'manual' || redirect === 'follow' ? redirect : null;
	if (mode === null) throw coded('EINVAL', 'invalid redirect mode');
	const timeoutMs = typeof value.timeoutMs === 'number' && Number.isFinite(value.timeoutMs) && value.timeoutMs > 0
		? Math.trunc(value.timeoutMs) : undefined;
	const request: P.FetchRequest = { method, url, headers: pairs, body: body.length > 0, redirect: mode, timeoutMs };
	return { request, body };
}

class GatewayImpl implements Gateway {
	readonly token: string;
	readonly path: string;
	readonly policy: Policy;
	readonly limits: Limits;
	readonly inbound: InboundRegistry;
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
		for (const entry of this.access.allowedHosts ?? DEFAULT_ALLOWED_HOSTS) {
			if (entry.toLowerCase().replace(/\.$/, '').endsWith('.localhost')) throw new Error('a Host name under .localhost is reserved for exposures; control routes answer only on exact loopback names');
		}
		this.inbound = new InboundRegistry({
			limits: this.limits,
			policy: this.policy,
			log: (event) => this.log(event),
			isLoopbackPeer,
			parseHostHeader,
			publicBase: { scheme: 'http', domain: 'localhost', port: null },
		});
		this.wss = new WebSocketServer({ noServer: true, maxPayload: this.limits.maxFrame + 64, perMessageDeflate: false, handleProtocols: (protocols) => (protocols.has(P.SUBPROTOCOL) ? P.SUBPROTOCOL : false) });
	}

	log(event: Record<string, unknown>): void {
		try { this.logger(event); } catch { /* a logger must not break the gateway */ }
	}

	policySummary(): P.Welcome['policy'] {
		return this.policy.summary();
	}

	describe(publicBase?: PublicBase): Record<string, unknown> {
		return {
			enabled: true, version: 1, ws: this.path, subprotocol: P.SUBPROTOCOL, tokenSubprotocolPrefix: P.TOKEN_SUBPROTOCOL_PREFIX,
			window: this.limits.window, aliases: [...this.policy.aliases.keys()], features: ['tcp', 'dns', 'inbound', 'fetch'],
			publicBase: publicBase ?? this.inbound.publicBaseView(), fetchPath: this.path + '/fetch',
		};
	}

	stats(): { sessions: number; streams: number; upstream: number; exposures: number } {
		let streams = 0;
		for (const session of this.sessions) streams += session.streamCount();
		return { sessions: this.sessions.size, streams, upstream: this.upstreamTotal, exposures: this.inbound.exposureCount() };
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
	private lookupNames(host: string, family: 0 | 4 | 6, deadline: number, owner: unknown, signal?: AbortSignal): Promise<Candidate[]> {
		const key = `${family}:${host.toLowerCase()}`;
		const now = Date.now();
		const hit = this.lookupCache.get(key);
		if (hit !== undefined && now - hit.at < (hit.error !== undefined ? 5_000 : 30_000)) return hit.error !== undefined ? Promise.reject(hit.error) : Promise.resolve(hit.value as Candidate[]);
		let pending = this.lookupsInFlight.get(key);
		if (pending === undefined) {
			pending = this.lookupGate.run(() => {
			const asked = Promise.resolve().then(() => (this.hooks.lookup ?? dns.promises.lookup)(host, { all: true, verbatim: true, family }));
			return withLookupDeadline(asked, signal, Math.max(1, deadline - Date.now()), `lookup ${host}`);
		}, deadline, owner).then((found) => {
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
	async resolveForConnect(host: string, family: 0 | 4 | 6, session: LookupOwner, signal?: AbortSignal): Promise<Candidate[]> {
		const literal = net.isIP(host.replace(/^\[|\]$/g, ''));
		if (literal !== 0) return [{ address: host.replace(/^\[|\]$/g, ''), family: literal === 6 ? 6 : 4 }];
		const alias = this.policy.alias(host);
		if (alias !== undefined) return [{ address: alias, family: net.isIP(alias) === 6 ? 6 : 4 }];
		return this.lookupCounted(host, family, session, signal);
	}

	/** A name lookup for `session`: it counts against the session's share until it really ends, not until the caller gives up. */
	private lookupCounted(host: string, family: 0 | 4 | 6, session: LookupOwner, signal?: AbortSignal): Promise<Candidate[]> {
		const key = `${family}:${host.toLowerCase()}`;
		if (!session.takeLookup(key)) return Promise.reject(Object.assign(new Error('too many name lookups outstanding in this session'), { code: 'EAI_AGAIN' }));
		const lookup = this.lookupNames(host, family, Date.now() + session.limits.resolveTimeoutMs, session, signal);
		const settled = () => session.doneLookup(key);
		lookup.then(settled, settled);
		return withTimeout(lookup, session.limits.resolveTimeoutMs, `lookup ${host}`);
	}

	/** A per-request lookup owner for the buffered fetch endpoint: explicit state, never a session-wide global. */
	private newLookupOwner(): LookupOwner {
		const names = new Map<string, number>();
		const limits = this.limits;
		return {
			limits,
			takeLookup: (key) => {
				const current = names.get(key) ?? 0;
				if (current >= limits.maxLookupsPerSession) return false;
				names.set(key, current + 1);
				return true;
			},
			doneLookup: (key) => {
				const current = names.get(key) ?? 0;
				if (current <= 1) names.delete(key);
				else names.set(key, current - 1);
			},
		};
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

	private denyUpgrade(socket: Duplex, status: number, reason: string): boolean {
		this.log({ event: 'upgrade-refused', status, reason });
		if (!socket.destroyed) {
			const text = status === 421 ? 'Misdirected Request' : status === 401 ? 'Unauthorized' : status === 503 ? 'Service Unavailable' : status === 400 ? 'Bad Request' : 'Forbidden';
			socket.write(`HTTP/1.1 ${status} ${text}\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
			socket.destroy();
		}
		return true;
	}

	private denyRequest(response: ServerResponse, status: number): boolean {
		if (response.headersSent) {
			response.destroy();
			return true;
		}
		for (const name of response.getHeaderNames()) response.removeHeader(name);
		response.writeHead(status, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Length': '0' });
		response.end();
		return true;
	}

	handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): boolean {
		const hostHeader = request.headers.host;
		const peer = request.socket.remoteAddress;
		const classification = this.inbound.classifyHost(hostHeader, peer);
		if (classification === 'reject403') return this.denyUpgrade(socket, 403, 'remote peers are not served');
		if (classification === 'reject421') return this.denyUpgrade(socket, 421, 'host not served by this gateway');
		if (classification === 'exposure') {
			/* The control namespace is reserved on EVERY Host: a page loaded from an exposure origin
			   must never be able to reach /info (which hands out the token) or /fetch by path. */
			const target = pathOf(request.url);
			if (target === this.path || target.startsWith(this.path + '/')) return this.denyUpgrade(socket, 421, 'control routes answer only on exact loopback names');
			const control = this.inbound.controlForHost(hostHeader);
			if (control === null) return this.denyUpgrade(socket, 421, 'host not served by this gateway');
			return this.inbound.handleUpgrade(request, socket, head, control.session, control.stream);
		}
		if (pathOf(request.url) !== this.path) return false;
		if (typeof request.socket.localPort === 'number') this.policy.denyOwnPort(request.socket.localPort);
		const access = checkRequest(request.headers, this.access, request.socket.remoteAddress);
		if (!access.ok) return this.denyUpgrade(socket, access.status, access.reason);
		const offered = String(request.headers['sec-websocket-protocol'] ?? '').split(',').map((entry) => entry.trim()).filter(Boolean);
		const token = offered.find((entry) => entry.startsWith(P.TOKEN_SUBPROTOCOL_PREFIX))?.slice(P.TOKEN_SUBPROTOCOL_PREFIX.length);
		if (!offered.includes(P.SUBPROTOCOL)) return this.denyUpgrade(socket, 400, 'subprotocol');
		if (!tokenMatches(token, this.token)) return this.denyUpgrade(socket, 401, 'token');
		if (this.sessions.size >= this.limits.maxSessions || this.pendingUpgrades >= this.limits.maxPendingUpgrades) return this.denyUpgrade(socket, 503, 'too many sessions');
		const publicBase = this.requestBase(request);
		/* publicBase belongs to THIS session. It is never written into the shared registry: a second
		   handshake with a forged Host port must not change another session's exposure URLs or /info. */
		this.pendingUpgrades++;
		let counted = true;
		const settled = () => { if (counted) { counted = false; this.pendingUpgrades--; } };
		socket.once('close', settled); // a handshake that fails never calls back
		this.wss.handleUpgrade(request, socket as never, head, (ws) => {
			settled();
			const session = new Session(this, ws, this.limits, publicBase, this.inbound);
			this.sessions.add(session);
			this.log({ event: 'session', session: session.id, origin: request.headers.origin ?? null });
		});
		return true;
	}

	handleRequest(request: IncomingMessage, response: ServerResponse): boolean {
		const hostHeader = request.headers.host;
		const peer = request.socket.remoteAddress;
		const classification = this.inbound.classifyHost(hostHeader, peer);
		if (classification === 'reject403') return this.denyRequest(response, 403);
		if (classification === 'reject421') return this.denyRequest(response, 421);
		if (classification === 'exposure') {
			/* The control namespace is reserved on EVERY Host: a page loaded from an exposure origin
			   must never be able to reach /info (which hands out the token) or /fetch by path. */
			const target = pathOf(request.url);
			if (target === this.path || target.startsWith(this.path + '/')) return this.denyRequest(response, 421);
			const control = this.inbound.controlForHost(hostHeader);
			if (control === null) return this.denyRequest(response, 421);
			return this.inbound.handleRequest(request, response, control.session, control.stream);
		}
		if (typeof request.socket.localPort === 'number') this.policy.denyOwnPort(request.socket.localPort);
		const target = pathOf(request.url);
		const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin', 'Content-Type': 'application/json' };
		if (target === this.path + '/info') {
			const access = checkRequest(request.headers, this.access, request.socket.remoteAddress);
			if (request.method !== 'GET' || !access.ok) {
				response.writeHead(access.ok ? 405 : access.status, headers);
				response.end(JSON.stringify({ error: access.ok ? 'method not allowed' : access.reason }));
				return true;
			}
			response.writeHead(200, headers);
			response.end(JSON.stringify({ ...this.describe(this.requestBase(request)), token: this.token }));
			return true;
		}
		if (target === this.path + '/fetch') {
			void this.serveFetch(request, response).catch(() => {
				this.log({ event: 'fetch-endpoint-error' });
				if (!response.headersSent) this.denyRequest(response, 502);
				else response.destroy();
			});
			return true;
		}
		return false;
	}

	/** The real listening port of this request, never a client-supplied Host port. */
	private requestBase(request: IncomingMessage): PublicBase {
		const encrypted = (request.socket as unknown as { encrypted?: boolean }).encrypted === true;
		return {
			scheme: encrypted ? 'https' : 'http',
			domain: 'localhost',
			port: typeof request.socket.localPort === 'number' ? request.socket.localPort : null,
		};
	}

	/** Buffered JSON transport, unchanged for peers that do not use the FETCH/FETCH_HEAD wire path. */
	private async serveFetch(request: IncomingMessage, response: ServerResponse): Promise<void> {
		const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin', 'Content-Type': 'application/json' };
		const answer = (status: number, body: unknown): void => {
			if (response.headersSent || response.writableEnded) return;
			let text: string;
			try { text = JSON.stringify(body); }
			catch { text = JSON.stringify({ error: 'the fetch answer could not be serialized' }); status = 502; }
			/* The guest reader refuses JSON over this cap. The gateway must refuse a large
			   answer itself, not answer 200 with a body the guest will reject as ENOBUFS. */
			if (Buffer.byteLength(text, 'utf8') > P.MAX_FETCH_JSON_BYTES) {
				text = JSON.stringify({ error: 'the fetch answer exceeds the JSON limit' });
				status = 413;
			}
			for (const name of response.getHeaderNames()) response.removeHeader(name);
			response.writeHead(status, headers);
			response.end(text);
		};
		request.on('error', () => {});
		const access = checkRequest(request.headers, this.access, request.socket.remoteAddress);
		if (!access.ok) return answer(access.status, { error: access.reason });
		if (request.method !== 'POST') return answer(405, { error: 'method not allowed' });
		const bearer = request.headers[FETCH_TOKEN_HEADER];
		if (typeof bearer !== 'string' || !tokenMatches(bearer, this.token)) return answer(401, { error: 'token' });
		let raw: Buffer | null;
		try { raw = await readBounded(request, MAX_FETCH_JSON_BYTES); } catch { return answer(400, { error: 'the request body could not be read' }); }
		if (raw === null) return answer(413, { error: 'request body too large' });
		let payload: unknown;
		try { payload = JSON.parse(raw.toString('utf8')); } catch { return answer(400, { error: 'invalid JSON' }); }
		let parsed: { request: P.FetchRequest; body: Uint8Array };
		try {
			parsed = parseFetchBody(payload, MAX_FETCH_JSON_BYTES);
		} catch (error) {
			this.log({ event: 'fetch-endpoint-error', code: (error as { code?: string } | null)?.code ?? '' });
			return answer(statusForFetchError(error), { error: 'the fetch request is invalid' });
		}
		const owner = this.newLookupOwner();
		const deps: FetchDeps = {
			policy: this.policy,
			resolveForConnect: (host, family, _session, signal) => this.resolveForConnect(host, family, owner, signal),
			limits: { maxFrame: this.limits.maxFrame, connectTimeoutMs: this.limits.connectTimeoutMs },
			log: (event) => this.log(event),
		};
		/* A client that times out or disconnects must not leave an upstream request alive. The
		   response 'close' event fires on normal completion too, so only abort before the answer. */
		const aborter = new AbortController();
		const abort = (): void => { if (!response.writableEnded) aborter.abort(); };
		request.once('aborted', abort);
		response.once('close', abort);
		try {
			const result = await executeFetch(deps, parsed.request, parsed.body, aborter.signal);
			answer(200, {
				status: result.head.status,
				statusText: result.head.statusText,
				headers: result.head.headers,
				bodyBase64: Buffer.from(result.body).toString('base64'),
				url: result.head.url,
			});
		} catch (error) {
			this.log({ event: 'fetch-endpoint-error', code: (error as { code?: string } | null)?.code ?? '' });
			if (!response.headersSent) answer(statusForFetchError(error), { error: 'the fetch could not be completed' });
			else response.destroy();
		} finally {
			request.removeListener('aborted', abort);
			response.removeListener('close', abort);
		}
	}

	async close(): Promise<void> {
		for (const session of [...this.sessions]) session.close();
		await this.inbound.close();
		await new Promise<void>((resolve) => this.wss.close(() => resolve()));
	}
}

export function createGateway(options: GatewayOptions = {}): Gateway {
	return new GatewayImpl(options);
}
