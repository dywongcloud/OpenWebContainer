/**
 * Inbound exposures and the shared byte pump.
 *
 * The gateway, never the container, chooses every address, port, label and exposure id. `EXPOSE` creates one `net.Server` on
 * `127.0.0.1`: for a TCP exposure that port is the advertised one; for an HTTP exposure it is an internal bridge port that is
 * never advertised (the browser reaches it by `Host: <label>.localhost` on the gateway's own HTTP server). Each accepted socket
 * becomes a NEW odd stream, announced with INBOUND instead of CONNECTED, and is paused until the client sends ACCEPT. From then
 * on it is the same DATA/CREDIT/END/CLOSE byte pump the egress path uses, with the same frame size and the same credit window.
 *
 * An HTTP upgrade is written to the bridge as a raw request head; the guest's 101 and every frame after it are opaque bytes.
 * No ResponseReader, no HTTP parser and no HTTP/2 coalescing sits on that path. All state lives on one `InboundRegistry`
 * instance, passed explicitly into each session; there is no module-level registry, cache or ambient token.
 */
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import type { ParsedHost } from './access.js';
import type { Policy } from './policy.js';
import * as P from './protocol.js';
import type { Limits, Stream } from './server.js';

export interface PublicBase {
	scheme: string;
	domain: string;
	port: number | null;
}

export interface InboundDeps {
	limits: Limits;
	policy: Policy;
	log(event: Record<string, unknown>): void;
	isLoopbackPeer(address: string | undefined): boolean;
	parseHostHeader(h: string | undefined): ParsedHost | null;
	publicBase: PublicBase;
}

export interface InboundSession {
	readonly id: string;
	/** This session's own advertised base, fixed at ITS validated handshake; never shared between sessions. */
	readonly publicBase: PublicBase;
	send(type: number, stream: number, payload?: Uint8Array | string): void;
	allocateServerStream(): number;
	readonly closed: boolean;
	/** Registers a server-owned relay. `initial` is bytes already read from the bridge before ACCEPT. */
	openInbound(id: number, socket: net.Socket, meta: P.InboundOpen, onDone: () => void, initial?: Buffer): Stream | null;
}

/** The capabilities a byte pump needs from its session. Everything is passed in; nothing is read from a global. */
export interface RelayDeps {
	limits: Limits;
	send(type: number, stream: number, payload?: Uint8Array | string): void;
	violation(id: number, detail: string): void;
	forget(id: number): void;
	congested(): boolean;
	whenDrained(resume: () => void): void;
	mapError(error: unknown): { reason: number; detail: string };
	log(event: Record<string, unknown>): void;
}

export interface RelayOptions {
	onRelease?: () => void;
	onDone?: () => void;
	/**
	 * An odd (server-opened) stream ends with a CLOSE from the gateway, even when the client initiated the graceful close. Without
	 * it the client has no terminal frame and hangs waiting for one that the half-open timer would only deliver 30 s later.
	 * Egress streams do not set this: there the client's CLOSE is already terminal.
	 */
	acknowledgeClose?: boolean;
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function coded(code: string, message: string): Error {
	return Object.assign(new Error(message), { code });
}

/** Grants credit back to a peer in batches: one CREDIT frame per turn of the event loop, not one per chunk. */
export class CreditBatcher {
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
			if (bytes > 0) {
				try { this.flush(bytes); } catch { /* a failing session send closes that session */ }
			}
		});
	}
}

/**
 * The post-connect half of a stream. Egress calls `attach(socket, true)` (which announces CONNECTED); inbound calls
 * `attach(socket, false)` after ACCEPT (INBOUND was already sent by the caller). No CONNECTED is ever sent on an odd stream.
 */
export class RelayStream implements Stream {
	private socket: net.Socket | null = null;
	private state: 'starting' | 'open' | 'closed' = 'starting';
	/** Bytes the client has said it can still take; DATA beyond this waits in `queue`. */
	private sendCredit: number;
	private queue: Buffer[] = [];
	private endQueued = false;
	/** Bytes the client sent and this side has not yet flushed to the socket; more than the window is a protocol violation. */
	private unflushed = 0;
	private closing: { reason: number; detail: string } | null = null;
	private waitingDrain = false;
	private halfOpenTimer: ReturnType<typeof setTimeout> | null = null;
	private stallTimer: ReturnType<typeof setTimeout> | null = null;
	private released = false;
	private doneCalled = false;
	private closeAcknowledged = false;

	constructor(private readonly deps: RelayDeps, readonly id: number, private readonly credit: CreditBatcher, private readonly options: RelayOptions = {}) {
		this.sendCredit = deps.limits.window;
	}

	isClosed(): boolean {
		return this.state === 'closed';
	}

	attach(socket: net.Socket, announceConnected: boolean): void {
		if (this.state === 'closed') {
			socket.destroy();
			this.settleDone();
			return;
		}
		this.socket = socket;
		this.state = 'open';
		if (announceConnected) {
			const connected: P.Connected = {
				family: socket.remoteFamily === 'IPv6' ? 6 : 4,
				remoteAddress: socket.remoteAddress ?? '',
				remotePort: socket.remotePort ?? 0,
				localAddress: socket.localAddress ?? '',
				localPort: socket.localPort ?? 0,
			};
			this.deps.send(P.Type.Connected, this.id, JSON.stringify(connected));
		}
		if (this.deps.limits.tcpIdleMs > 0) {
			socket.setTimeout(this.deps.limits.tcpIdleMs, () => this.destroy(P.Reason.Timeout, 'idle timeout', true));
		}
		socket.on('data', (chunk: Buffer) => this.fromSocket(chunk));
		socket.on('end', () => {
			if (this.state !== 'open') return;
			if (this.queue.length === 0) this.deps.send(P.Type.End, this.id);
			else this.endQueued = true;
			this.armHalfOpen();
		});
		socket.on('error', (error) => {
			const mapped = this.deps.mapError(error);
			this.upstreamDone(mapped.reason, mapped.detail, true);
		});
		socket.on('close', (hadError) => this.upstreamDone(hadError ? P.Reason.NetworkError : P.Reason.Ok, '', hadError));
		socket.resume();
	}

	/** Bytes read from the socket before it was attached (the tail of a private bridge frame) enter the same pump. */
	push(chunk: Buffer): void {
		this.fromSocket(chunk);
	}

	onFrame(frame: P.Frame): void {
		if (this.state === 'closed') return;
		switch (frame.type) {
			case P.Type.Data: {
				if (this.state !== 'open' || this.socket === null) return this.deps.violation(this.id, 'data before the stream was connected');
				const length = frame.payload.length;
				if (length > this.deps.limits.maxFrame) return this.deps.violation(this.id, 'data frame larger than maxFrame');
				this.unflushed += length;
				if (this.unflushed > this.deps.limits.window) return this.deps.violation(this.id, 'more data in flight than the window granted');
				this.socket.write(frame.payload, () => {
					this.unflushed -= length;
					if (this.state === 'open') this.credit.add(length);
				});
				return;
			}
			case P.Type.Credit: {
				/* credit is bytes the client has taken of what was sent: it can never put the total above the window */
				const granted = P.decodeCredit(frame.payload);
				if (this.sendCredit + granted > this.deps.limits.window) return this.deps.violation(this.id, 'credit above the window');
				this.sendCredit += granted;
				this.flushQueue();
				return;
			}
			case P.Type.End:
				this.socket?.end();
				this.armHalfOpen();
				return;
			case P.Type.Close: {
				/* A reset is an abort; anything else is the client being done. An odd (server-opened)
				   stream still needs one terminal CLOSE from the gateway, even when the client closed
				   it first; egress streams leave their own CLOSE terminal. */
				const reason = P.decodeReason(frame.payload).reason;
				this.acknowledgeClose(reason === P.Reason.Reset ? P.Reason.Reset : P.Reason.Ok);
				if (reason === P.Reason.Reset) this.destroy(P.Reason.Reset, '', false);
				else this.closeGracefully();
				return;
			}
			default:
				return;
		}
	}

	/** A connect that failed before the socket existed: one FAIL, then the stream is forgotten. */
	fail(reason: number, detail: string): void {
		if (this.state === 'closed') return;
		this.state = 'closed';
		this.clearHalfOpen();
		this.release();
		this.settleDone();
		this.deps.send(P.Type.Fail, this.id, P.encodeReason(reason, detail));
		this.deps.forget(this.id);
	}

	/** The socket is finished (closed or failed): tell the client once, then forget the stream. */
	finish(reason: number, detail: string): void {
		if (this.state === 'closed') return;
		this.state = 'closed';
		this.clearHalfOpen();
		this.release();
		this.settleDone();
		/* One terminal CLOSE. An odd stream is server-opened: a peer FIN ends the socket but the
		   client still needs the frame, and no later CLOSE(Ok) from the client is guaranteed. */
		this.acknowledgeClose(reason);
		if (!this.closeAcknowledged) this.deps.send(P.Type.Close, this.id, P.encodeReason(reason, detail));
		this.deps.forget(this.id);
	}

	destroy(reason: number, detail = '', notify = true): void {
		if (this.state === 'closed') return;
		this.state = 'closed';
		this.clearHalfOpen();
		this.release();
		this.settleDone();
		if (notify) this.acknowledgeClose(reason);
		if (notify && !this.closeAcknowledged) this.deps.send(P.Type.Close, this.id, P.encodeReason(reason, detail));
		this.socket?.destroy();
		this.deps.forget(this.id);
	}

	/**
	 * The upstream socket is over. What it delivered before that still goes to the client, so the CLOSE waits for the queue (a CLOSE
	 * that overtook queued data is a download with its tail cut off, and nothing says so).
	 */
	private upstreamDone(reason: number, detail: string, abrupt = false): void {
		if (this.state === 'closed' || this.closing !== null) return;
		if (abrupt) {
			/* An RST or a socket error discards bytes that could never be delivered. The terminal
			   CLOSE does not wait for CREDIT the peer will never grant. */
			this.queue.length = 0;
			this.endQueued = false;
			this.clearStall();
			this.socket?.destroy();
			return this.finish(reason, detail);
		}
		if (this.queue.length === 0) {
			if (this.endQueued) {
				this.endQueued = false;
				this.deps.send(P.Type.End, this.id);
			}
			return this.finish(reason, detail);
		}
		this.closing = { reason, detail };
		this.armStall();
		this.flushQueue();
	}

	/** A queued relay whose peer is gone and whose client stops granting CREDIT must still end. */
	private armStall(): void {
		if (this.stallTimer !== null || this.state !== 'open') return;
		const ms = this.deps.limits.halfOpenTimeoutMs;
		if (ms <= 0) return;
		this.stallTimer = setTimeout(() => {
			this.stallTimer = null;
			this.queue.length = 0;
			this.destroy(P.Reason.Timeout, 'the peer stopped reading', true);
		}, ms);
		this.stallTimer.unref();
	}

	private clearStall(): void {
		if (this.stallTimer !== null) clearTimeout(this.stallTimer);
		this.stallTimer = null;
	}

	/** Called by InboundStream before ACCEPT so a rejected inbound stream still gets its one CLOSE. */
	acknowledgeClientClose(reason: number): void {
		this.acknowledgeClose(reason);
	}

	/** One terminal CLOSE for an odd stream. The client's own CLOSE is terminal only for egress streams. */
	private acknowledgeClose(reason: number): void {
		if (!this.options.acknowledgeClose || this.closeAcknowledged) return;
		this.closeAcknowledged = true;
		this.deps.send(P.Type.Close, this.id, P.encodeReason(reason, ''));
	}

	/** The client is done with the stream: stop talking to it, but let what it already wrote reach the socket before the connection closes. */
	private closeGracefully(): void {
		if (this.state === 'closed') return;
		const socket = this.socket;
		this.state = 'closed';
		this.clearHalfOpen();
		this.deps.forget(this.id);
		if (socket === null || socket.destroyed) {
			this.release();
			this.settleDone();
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
			this.settleDone();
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
		const maxFrame = this.deps.limits.maxFrame;
		/* the WebSocket itself is backed up (the container reads slowly, or the link is): stop reading sockets until it drains */
		if (this.queue.length > 0 && this.deps.congested()) {
			this.armStall();
			if (!socket.isPaused()) socket.pause();
			if (!this.waitingDrain) {
				this.waitingDrain = true;
				this.deps.whenDrained(() => { this.waitingDrain = false; this.flushQueue(); });
			}
			return;
		}
		if (this.queue.length === 0) this.clearStall();
		while (this.queue.length > 0 && this.sendCredit > 0) {
			const head = this.queue[0];
			const take = Math.min(head.length, maxFrame, this.sendCredit);
			this.deps.send(P.Type.Data, this.id, head.subarray(0, take));
			this.sendCredit -= take;
			if (take === head.length) this.queue.shift();
			else this.queue[0] = head.subarray(take);
		}
		if (this.queue.length > 0) {
			this.armStall();
			if (!socket.isPaused()) socket.pause();
			return;
		}
		if (socket.isPaused() && !socket.destroyed) socket.resume();
		if (this.endQueued) {
			this.endQueued = false;
			this.deps.send(P.Type.End, this.id);
		}
		if (this.closing !== null) {
			const { reason, detail } = this.closing;
			this.closing = null;
			this.finish(reason, detail);
		}
	}

	private armHalfOpen(): void {
		if (this.halfOpenTimer !== null || this.state !== 'open') return;
		const ms = this.deps.limits.halfOpenTimeoutMs;
		if (ms <= 0) return;
		this.halfOpenTimer = setTimeout(() => {
			this.halfOpenTimer = null;
			this.destroy(P.Reason.Timeout, 'half-open timeout', true);
		}, ms);
		this.halfOpenTimer.unref();
	}

	private clearHalfOpen(): void {
		if (this.halfOpenTimer !== null) clearTimeout(this.halfOpenTimer);
		this.halfOpenTimer = null;
		this.clearStall();
	}

	private release(): void {
		if (this.released) return;
		this.released = true;
		try { this.options.onRelease?.(); } catch (error) { this.deps.log({ event: 'relay-release-error', stream: this.id, detail: messageOf(error) }); }
	}

	private settleDone(): void {
		if (this.doneCalled) return;
		this.doneCalled = true;
		try { this.options.onDone?.(); } catch (error) { this.deps.log({ event: 'relay-done-error', stream: this.id, detail: messageOf(error) }); }
	}
}

/** One odd stream before and after ACCEPT. Nothing is sent to the client as DATA until ACCEPT arrives. */
export class InboundStream implements Stream {
	private state: 'pending' | 'open' | 'closed' = 'pending';
	private acceptTimer: ReturnType<typeof setTimeout> | null = null;
	private readonly relay: RelayStream;
	private pendingFrames: P.Frame[] = [];
	private pendingBytes: Buffer[] = [];
	private pendingBytesTotal = 0;
	private doneCalled = false;

	constructor(private readonly deps: RelayDeps, private readonly session: InboundSession, readonly id: number,
		private readonly socket: net.Socket, private readonly meta: P.InboundOpen, private readonly onDone: () => void) {
		this.relay = new RelayStream(deps, id, new CreditBatcher((bytes) => deps.send(P.Type.Credit, id, P.encodeCredit(bytes))), {
			onDone: () => this.finish(),
			acknowledgeClose: true,
		});
	}

	start(): void {
		if (this.doneCalled || this.session.closed) {
			this.socket.destroy();
			this.finish();
			return;
		}
		this.session.send(P.Type.Inbound, this.id, JSON.stringify(this.meta));
		this.acceptTimer = setTimeout(() => {
			this.acceptTimer = null;
			this.deps.send(P.Type.Close, this.id, P.encodeReason(P.Reason.Timeout, 'inbound was not accepted'));
			this.destroy(P.Reason.Timeout, '', false);
		}, this.deps.limits.acceptTimeoutMs);
		this.acceptTimer.unref();
	}

	push(chunk: Buffer): void {
		if (this.doneCalled || chunk.length === 0) return;
		if (this.state === 'open') return this.relay.push(chunk);
		this.pendingBytesTotal += chunk.length;
		if (this.pendingBytesTotal > this.deps.limits.window) return this.destroy(P.Reason.Protocol, 'too many bytes before ACCEPT', true);
		this.pendingBytes.push(Buffer.from(chunk));
	}

	onFrame(frame: P.Frame): void {
		if (this.doneCalled) return;
		if (this.state === 'open') return this.relay.onFrame(frame);
		switch (frame.type) {
			case P.Type.Accept:
				if (frame.payload.length !== 0) return this.destroy(P.Reason.Protocol, 'ACCEPT must be empty', true);
				this.accept();
				return;
			case P.Type.Close: {
				const reason = P.decodeReason(frame.payload).reason;
				this.relay.acknowledgeClientClose(reason === P.Reason.Reset ? P.Reason.Reset : P.Reason.Ok);
				this.destroy(reason === P.Reason.Reset ? P.Reason.Reset : P.Reason.Voluntary, '', false);
				return;
			}
			case P.Type.Data:
			case P.Type.Credit:
			case P.Type.End:
				if (this.pendingFrames.length >= 64) return this.destroy(P.Reason.Protocol, 'too many frames before ACCEPT', true);
				this.pendingFrames.push(frame);
				return;
			default:
				this.deps.violation(this.id, `frame type 0x${frame.type.toString(16)} before ACCEPT`);
				return;
		}
	}

	private accept(): void {
		if (this.acceptTimer !== null) clearTimeout(this.acceptTimer);
		this.acceptTimer = null;
		this.state = 'open';
		this.relay.attach(this.socket, false);
		const frames = this.pendingFrames;
		this.pendingFrames = [];
		for (const frame of frames) {
			if (this.doneCalled) return;
			this.relay.onFrame(frame);
		}
		const bytes = this.pendingBytes;
		this.pendingBytes = [];
		this.pendingBytesTotal = 0;
		for (const chunk of bytes) {
			if (this.doneCalled) return;
			this.relay.push(chunk);
		}
	}

	destroy(reason: number, detail = '', notify = true): void {
		if (this.doneCalled) return;
		this.state = 'closed';
		this.relay.destroy(reason, detail, notify);
		this.finish();
	}

	private finish(): void {
		if (this.doneCalled) return;
		this.doneCalled = true;
		if (this.acceptTimer !== null) clearTimeout(this.acceptTimer);
		this.acceptTimer = null;
		this.pendingFrames = [];
		this.pendingBytes = [];
		this.pendingBytesTotal = 0;
		if (!this.socket.destroyed) this.socket.destroy();
		try { this.onDone(); } catch (error) { this.deps.log({ event: 'inbound-done-error', session: this.session.id, detail: messageOf(error) }); }
	}
}

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';
const LABEL_PATTERN = /^([a-z2-7]{16})\.localhost$/;
const LOOPBACK_NAMES = new Set(['localhost', '127.0.0.1', '[::1]']);
const HOP_REQUEST = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'te', 'trailer', 'proxy-authenticate', 'proxy-authorization', 'expect', 'accept-encoding', 'x-owc-gateway-token', 'host', 'content-length']);
const HOP_RESPONSE = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'te', 'trailer', 'proxy-authenticate', 'proxy-authorization']);
const HTTP_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const MAX_BRIDGE_META = 4096;

/** Bounded recent-label ledger; see usedLabels. */
const MAX_REMEMBERED_LABELS = 4096;

/** 10 random bytes -> exactly 16 lowercase RFC4648 base32 symbols. Node has no base32 Buffer encoding. */
function mintLabel(bytes: Uint8Array): string {
	let bits = 0;
	let acc = 0;
	let out = '';
	for (const byte of bytes) {
		acc = (acc << 8) | byte;
		bits += 8;
		while (bits >= 5) {
			bits -= 5;
			out += BASE32[(acc >>> bits) & 31];
			acc &= (1 << bits) - 1;
		}
	}
	return out;
}

interface BridgeMeta {
	host: string;
	method?: string;
	path?: string;
	peer: { address: string; port: number };
}

function encodeBridgeMeta(meta: BridgeMeta): Buffer {
	const json = Buffer.from(JSON.stringify(meta), 'utf8');
	if (json.length === 0 || json.length > MAX_BRIDGE_META) throw coded('EINVAL', 'bridge metadata is too large');
	const out = Buffer.allocUnsafe(4 + json.length);
	out.writeUInt32LE(json.length, 0);
	json.copy(out, 4);
	return out;
}

function decodeBridgeMeta(bytes: Buffer): BridgeMeta {
	const parsed: unknown = JSON.parse(bytes.toString('utf8'));
	if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw coded('EINVAL', 'bridge metadata is not an object');
	const value = parsed as Record<string, unknown>;
	const host = value.host;
	const peer = value.peer;
	if (typeof host !== 'string' || host.length > 255) throw coded('EINVAL', 'bridge host is invalid');
	if (peer === null || typeof peer !== 'object' || Array.isArray(peer)) throw coded('EINVAL', 'bridge peer is invalid');
	const address = (peer as Record<string, unknown>).address;
	const port = (peer as Record<string, unknown>).port;
	if (typeof address !== 'string' || address.length > 64 || !Number.isInteger(port) || (port as number) < 0 || (port as number) > 65535) throw coded('EINVAL', 'bridge peer is invalid');
	const meta: BridgeMeta = { host, peer: { address, port: port as number } };
	const method = value.method;
	const path = value.path;
	if (typeof method === 'string' && method.length > 0 && method.length <= 32 && HTTP_TOKEN.test(method)) meta.method = method;
	if (typeof path === 'string' && path.length > 0 && path.length <= 4096 && !/[\r\n\0]/.test(path)) meta.path = path;
	return meta;
}

interface Exposure {
	id: number;
	label: string;
	kind: 'tcp' | 'http';
	targetPort: number;
	controlStream: number;
	session: InboundSession;
	server: net.Server;
	bridgePort: number;
	bound: boolean;
	alive: boolean;
	ready: Promise<P.Exposed>;
	resolveReady: (value: P.Exposed) => void;
	rejectReady: (error: unknown) => void;
	sockets: Set<net.Socket>;
}

function headerPairs(raw: string[], strip: Set<string>): Record<string, string | string[]> {
	const excluded = new Set(strip);
	for (let index = 0; index + 1 < raw.length; index += 2) {
		if ((raw[index] ?? '').toLowerCase() !== 'connection') continue;
		for (const token of (raw[index + 1] ?? '').split(',')) {
			const name = token.trim().toLowerCase();
			if (name !== '') excluded.add(name);
		}
	}
	const out: Record<string, string | string[]> = {};
	for (let index = 0; index + 1 < raw.length; index += 2) {
		const name = (raw[index] ?? '').toLowerCase();
		const value = raw[index + 1] ?? '';
		if (excluded.has(name) || !HTTP_TOKEN.test(name) || /[\r\n\0]/.test(value)) continue;
		const existing = out[name];
		if (existing === undefined) out[name] = value;
		else if (Array.isArray(existing)) existing.push(value);
		else out[name] = [existing, value];
	}
	return out;
}

export class InboundRegistry {
	private readonly byLabel = new Map<string, Exposure>();
	private readonly byId = new Map<number, Exposure>();
	private readonly bySession = new Map<InboundSession, Set<Exposure>>();
	/** Bounded ledger of recently used labels: an 80-bit random label cannot collide with a live
	 *  exposure (guarded by byLabel), and a rolling window keeps churn from growing the heap. */
	private readonly usedLabels = new Set<string>();
	private readonly labelOrder: string[] = [];
	private readonly inboundBySession = new Map<InboundSession, number>();
	private readonly pendingTimers = new Set<ReturnType<typeof setTimeout>>();
	private readonly pendingCloses = new Set<Promise<void>>();
	private publicBase: PublicBase;
	private nextExposureId = 1;
	private inboundTotal = 0;

	constructor(private readonly deps: InboundDeps) {
		this.publicBase = { scheme: deps.publicBase.scheme, domain: deps.publicBase.domain, port: deps.publicBase.port };
	}

	/** The static default base, used only by /info when no request base was supplied. Never mutated by a handshake. */
	publicBaseView(): PublicBase {
		return { ...this.publicBase };
	}

	exposureCount(): number {
		return this.byId.size;
	}

	/** Returns the exposure id. The final Exposed (with the OS-assigned port) resolves from whenListening(id). */
	expose(session: InboundSession, stream: number, request: P.ExposeRequest): number {
		if (session.closed) throw coded('EACCES', 'the session is closed');
		if (request === null || typeof request !== 'object' || (request.kind !== 'tcp' && request.kind !== 'http')) throw coded('EPOLICY', 'EXPOSE needs a tcp or http kind');
		if (!Number.isInteger(request.targetPort) || request.targetPort < 1 || request.targetPort > 65535) throw coded('EPOLICY', 'EXPOSE needs a valid target port');
		const portVerdict = this.deps.policy.checkPort(request.targetPort);
		if (portVerdict !== null) throw coded('EPOLICY', 'the target port is refused by the gateway policy');
		const owned = this.bySession.get(session);
		if ((owned?.size ?? 0) >= this.deps.limits.maxExposuresPerSession) throw coded('ENOBUFS', 'too many exposures in this session');
		if (this.byId.size >= this.deps.limits.maxExposuresTotal) throw coded('ENOBUFS', 'too many exposures on this gateway');
		if (owned !== undefined) {
			for (const entry of owned) {
				if (entry.controlStream === stream) throw coded('EACCES', 'this control stream already owns an exposure');
			}
		}
		if (this.nextExposureId > 0xffffffff) throw coded('ENOBUFS', 'exposure id space is exhausted');
		const id = this.nextExposureId++;
		let label = '';
		if (request.kind === 'http') {
			for (let attempt = 0; attempt < 32; attempt++) {
				const candidate = mintLabel(randomBytes(10));
				if (!this.usedLabels.has(candidate) && !this.byLabel.has(candidate)) { label = candidate; break; }
			}
			if (label === '') throw coded('ENOBUFS', 'no exposure label is available');
			this.usedLabels.add(label);
			this.labelOrder.push(label);
			while (this.labelOrder.length > MAX_REMEMBERED_LABELS) {
				const oldest = this.labelOrder.shift();
				if (oldest !== undefined) this.usedLabels.delete(oldest);
			}
		}
		/* The OS assigns the loopback port. This cannot collide with another process, cannot
		   exhaust a 16000-slot table, and is released as soon as the exposure closes. */
		const server = net.createServer({ allowHalfOpen: true, pauseOnConnect: true });
		server.maxConnections = this.deps.limits.maxInboundPerSession;
		let resolveReady: (value: P.Exposed) => void = () => {};
		let rejectReady: (error: unknown) => void = () => {};
		const ready = new Promise<P.Exposed>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
		ready.catch(() => {});
		const exposure: Exposure = {
			id, label, kind: request.kind, targetPort: request.targetPort, controlStream: stream, session, server, bridgePort: 0,
			bound: false, alive: true, ready, resolveReady, rejectReady, sockets: new Set(),
		};
		this.byId.set(id, exposure);
		if (label !== '') this.byLabel.set(label, exposure);
		let set = this.bySession.get(session);
		if (set === undefined) { set = new Set(); this.bySession.set(session, set); }
		set.add(exposure);
		server.on('error', (error) => {
			this.deps.log({ event: 'exposure-listener-error', session: session.id, kind: request.kind, targetPort: request.targetPort, detail: messageOf(error) });
			if (!exposure.bound) exposure.rejectReady(error);
			this.destroyExposure(exposure, 'listener error');
		});
		server.on('connection', (socket) => this.onConnection(exposure, socket));
		server.on('listening', () => {
			if (!exposure.alive) return;
			const address = server.address();
			const port = address !== null && typeof address === 'object' ? address.port : 0;
			if (!Number.isInteger(port) || port < 1 || port > 65535) {
				exposure.rejectReady(coded('ENOBUFS', 'the listener did not report a usable port'));
				this.destroyExposure(exposure, 'listener without a port');
				return;
			}
			exposure.bridgePort = port;
			this.deps.policy.denyExposurePort(port);
			exposure.bound = true;
			const exposed: P.Exposed = request.kind === 'tcp'
				? { id, kind: 'tcp', targetPort: request.targetPort, host: '127.0.0.1', port, url: null }
				: this.httpExposed(id, label, request.targetPort, session.publicBase);
			exposure.resolveReady(exposed);
		});
		try {
			server.listen(0, '127.0.0.1');
		} catch (error) {
			exposure.rejectReady(error);
			this.destroyExposure(exposure, 'listener could not start');
			throw error;
		}
		this.deps.log({ event: 'exposure-open', session: session.id, kind: request.kind, targetPort: request.targetPort, exposure: id });
		return id;
	}

	/** Resolves with the final Exposed once the listener is really bound; rejects with the bind error otherwise. */
	whenListening(id: number): Promise<P.Exposed> {
		const exposure = this.byId.get(id);
		if (exposure === undefined) return Promise.reject(coded('ENOTFOUND', 'exposure not found'));
		return exposure.ready;
	}

	unexpose(session: InboundSession, stream: number, id: number): void {
		const exposure = this.byId.get(id);
		if (exposure === undefined || !exposure.alive || exposure.session !== session || exposure.controlStream !== stream) throw coded('ENOTFOUND', 'exposure not found on this control stream');
		this.destroyExposure(exposure, 'unexposed');
	}

	classifyHost(hostHeader: string | undefined, peer: string | undefined): 'control' | 'exposure' | 'reject421' | 'reject403' {
		const parsed = this.deps.parseHostHeader(hostHeader);
		if (parsed === null) return 'reject421';
		const hostname = parsed.hostname;
		const namespace = hostname.endsWith('.localhost');
		const loopbackName = LOOPBACK_NAMES.has(hostname);
		if (!this.deps.isLoopbackPeer(peer) && (namespace || loopbackName)) return 'reject403';
		if (namespace) {
			const label = LABEL_PATTERN.exec(hostname)?.[1];
			if (label === undefined) return 'reject421';
			const exposure = this.byLabel.get(label);
			if (exposure === undefined || !exposure.alive || exposure.session.closed) return 'reject421';
			return 'exposure';
		}
		return 'control';
	}

	/** The owning control channel of a live exposure, for the caller's explicit binding check. */
	controlForHost(hostHeader: string | undefined): { session: InboundSession; stream: number } | null {
		const parsed = this.deps.parseHostHeader(hostHeader);
		const label = parsed === null ? undefined : LABEL_PATTERN.exec(parsed.hostname)?.[1];
		const exposure = label === undefined ? undefined : this.byLabel.get(label);
		if (exposure === undefined || !exposure.alive || exposure.session.closed) return null;
		return { session: exposure.session, stream: exposure.controlStream };
	}

	handleRequest(request: IncomingMessage, response: ServerResponse, session: InboundSession, stream: number): boolean {
		const exposure = this.exposureFor(request.headers.host, session, stream, 'http');
		const peer = request.socket.remoteAddress;
		if (peer !== undefined && !this.deps.isLoopbackPeer(peer)) return this.denyResponse(response, 403);
		if (exposure === null) return this.denyResponse(response, 421);
		if (!exposure.bound) return this.denyResponse(response, 503);
		let prefix: Buffer;
		try { prefix = encodeBridgeMeta(this.metaOf(request)); } catch { return this.denyResponse(response, 400); }
		let bridge: net.Socket;
		try {
			bridge = net.connect({ host: '127.0.0.1', port: exposure.bridgePort, allowHalfOpen: true, noDelay: true });
			/* queued before Node writes the request head: the bridge reads the private frame first */
			bridge.write(prefix);
		} catch {
			return this.denyResponse(response, 502);
		}
		let failed = false;
		const fail = (status: number): void => {
			if (failed) return;
			failed = true;
			bridge.destroy();
			if (!response.headersSent) this.denyResponse(response, status);
			else response.destroy();
		};
		bridge.on('error', () => fail(502));
		let proxyRes: IncomingMessage | null = null;
		try {
			const proxyReq = http.request({
				host: '127.0.0.1',
				port: exposure.bridgePort,
				method: request.method ?? 'GET',
				path: request.url ?? '/',
				headers: this.requestHeaders(request),
				setHost: false,
				createConnection: () => bridge,
			}, (res) => {
				proxyRes = res;
				res.on('error', () => fail(502));
				res.on('aborted', () => fail(504));
				try {
					for (const name of response.getHeaderNames()) response.removeHeader(name);
					response.writeHead(res.statusCode ?? 502, res.statusMessage ?? '', this.responseHeaders(res.rawHeaders));
					res.pipe(response);
				} catch (error) {
					this.deps.log({ event: 'exposure-response-error', session: session.id, detail: messageOf(error) });
					fail(502);
				}
			});
			proxyReq.on('error', () => fail(502));
			proxyReq.setTimeout(this.deps.limits.halfOpenTimeoutMs, () => fail(504));
			request.on('error', () => fail(502));
			request.on('aborted', () => fail(502));
			response.on('close', () => {
				if (!response.writableEnded) { proxyRes?.destroy(); bridge.destroy(); }
			});
			request.pipe(proxyReq);
		} catch (error) {
			this.deps.log({ event: 'exposure-proxy-error', session: session.id, detail: messageOf(error) });
			fail(502);
		}
		return true;
	}

	handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer, session: InboundSession, stream: number): boolean {
		const exposure = this.exposureFor(request.headers.host, session, stream, 'http');
		const peer = request.socket.remoteAddress;
		if (peer !== undefined && !this.deps.isLoopbackPeer(peer)) return this.denyUpgrade(socket, 403);
		if (exposure === null) return this.denyUpgrade(socket, 421);
		if (!exposure.bound) return this.denyUpgrade(socket, 503);
		let prefix: Buffer;
		let rawHead: Buffer;
		try {
			prefix = encodeBridgeMeta(this.metaOf(request));
			rawHead = this.rawUpgradeHead(request);
		} catch {
			return this.denyUpgrade(socket, 400);
		}
		let bridge: net.Socket;
		try {
			bridge = net.connect({ host: '127.0.0.1', port: exposure.bridgePort, allowHalfOpen: true, noDelay: true });
		} catch {
			return this.denyUpgrade(socket, 502);
		}
		let relaying = false;
		const fail = (status: number): void => {
			bridge.destroy();
			if (!relaying && !socket.destroyed) this.denyUpgrade(socket, status);
			else socket.destroy();
		};
		bridge.on('error', () => fail(502));
		socket.on('error', () => { bridge.destroy(); });
		socket.on('close', () => { bridge.destroy(); });
		bridge.on('connect', () => {
			bridge.write(Buffer.concat([prefix, rawHead, Buffer.isBuffer(head) ? head : Buffer.alloc(0)]), (error) => {
				if (error) return fail(502);
				relaying = true;
				socket.pipe(bridge);
				bridge.pipe(socket);
			});
		});
		return true;
	}

	closeSession(session: InboundSession): void {
		const owned = this.bySession.get(session);
		if (owned !== undefined) for (const exposure of [...owned]) this.destroyExposure(exposure, 'session closed');
		/* Live inbound streams may still be winding down; drop the counter key so the Session is collectable. */
		this.inboundBySession.delete(session);
	}

	async close(): Promise<void> {
		for (const exposure of [...this.byId.values()]) this.destroyExposure(exposure, 'gateway closed');
		this.inboundBySession.clear();
		this.usedLabels.clear();
		this.labelOrder.length = 0;
		for (const timer of [...this.pendingTimers]) this.clearTimer(timer);
		await Promise.all([...this.pendingCloses]);
	}

	private httpExposed(id: number, label: string, targetPort: number, base: PublicBase): P.Exposed {
		const host = `${label}.${base.domain}`;
		const port = base.port;
		const url = `${base.scheme}://${host}${port === null ? '' : ':' + port}/`;
		return { id, kind: 'http', targetPort, host, port, url };
	}

	private exposureFor(hostHeader: string | undefined, session: InboundSession, stream: number, kind: 'tcp' | 'http'): Exposure | null {
		const parsed = this.deps.parseHostHeader(hostHeader);
		const label = parsed === null ? undefined : LABEL_PATTERN.exec(parsed.hostname)?.[1];
		const exposure = label === undefined ? undefined : this.byLabel.get(label);
		if (exposure === undefined || !exposure.alive || exposure.kind !== kind) return null;
		if (exposure.session !== session || exposure.controlStream !== stream || session.closed) return null;
		return exposure;
	}

	private metaOf(request: IncomingMessage): BridgeMeta {
		return {
			host: request.headers.host ?? '',
			method: request.method,
			path: request.url,
			peer: { address: request.socket.remoteAddress ?? '', port: request.socket.remotePort ?? 0 },
		};
	}

	private requestHeaders(request: IncomingMessage): OutgoingHttpHeaders {
		const out = headerPairs(request.rawHeaders, HOP_REQUEST);
		out.host = request.headers.host ?? `${this.publicBase.domain}${this.publicBase.port === null ? '' : ':' + this.publicBase.port}`;
		return out;
	}

	private responseHeaders(raw: string[]): OutgoingHttpHeaders {
		return headerPairs(raw, HOP_RESPONSE);
	}

	private rawUpgradeHead(request: IncomingMessage): Buffer {
		const lines = [`${request.method ?? 'GET'} ${request.url ?? '/'} HTTP/${request.httpVersion ?? '1.1'}`];
		const raw = request.rawHeaders;
		for (let index = 0; index + 1 < raw.length; index += 2) {
			const name = (raw[index] ?? '').toLowerCase();
			if (name === 'x-owc-gateway-token' || name === 'proxy-connection') continue;
			lines.push(`${raw[index]}: ${raw[index + 1] ?? ''}`);
		}
		return Buffer.from(lines.join('\r\n') + '\r\n\r\n', 'latin1');
	}

	private denyResponse(response: ServerResponse, status: number): boolean {
		if (response.headersSent) {
			response.destroy();
			return true;
		}
		for (const name of response.getHeaderNames()) response.removeHeader(name);
		response.writeHead(status, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Length': '0' });
		response.end();
		return true;
	}

	private denyUpgrade(socket: Duplex, status: number): boolean {
		const text = status === 403 ? 'Forbidden' : status === 421 ? 'Misdirected Request' : status === 400 ? 'Bad Request' : 'Bad Gateway';
		if (!socket.destroyed) {
			socket.write(`HTTP/1.1 ${status} ${text}\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
			socket.destroy();
		}
		return true;
	}

	private onConnection(exposure: Exposure, socket: net.Socket): void {
		exposure.sockets.add(socket);
		socket.on('error', () => {});
		let opened: Stream | null = null;
		let prefixTimer: ReturnType<typeof setTimeout> | null = null;
		const cancelTimer = (): void => {
			if (prefixTimer !== null) this.clearTimer(prefixTimer);
			prefixTimer = null;
		};
		socket.once('close', () => {
			exposure.sockets.delete(socket);
			cancelTimer();
			/* An odd stream is server-opened: its owner needs one terminal CLOSE even when the
			   accepted socket went away first. RelayStream emits it at most once (acknowledgeClose). */
			opened?.destroy(P.Reason.Ok, '', true);
		});
		const reject = (reason: string): void => {
			this.deps.log({ event: 'inbound-refused', session: exposure.session.id, reason });
			socket.destroy();
		};
		if (!exposure.alive || exposure.session.closed || !this.canAccept(exposure.session)) return reject('exposure closed or inbound cap reached');
		socket.setNoDelay(true);
		socket.pause();
		if (exposure.kind === 'tcp') {
			opened = this.attach(exposure, socket, { host: '', peer: { address: socket.remoteAddress ?? '', port: socket.remotePort ?? 0 } }, Buffer.alloc(0));
			return;
		}
		let buffered = Buffer.alloc(0);
		let expected = -1;
		const onData = (chunk: Buffer): void => {
			buffered = Buffer.concat([buffered, chunk]);
			if (expected < 0) {
				if (buffered.length < 4) return;
				expected = buffered.readUInt32LE(0);
				if (expected === 0 || expected > MAX_BRIDGE_META) {
					cancelTimer();
					socket.removeListener('data', onData);
					reject('bad bridge frame');
					return;
				}
			}
			if (buffered.length < 4 + expected) return;
			const metaBytes = buffered.subarray(4, 4 + expected);
			const rest = buffered.subarray(4 + expected);
			socket.removeListener('data', onData);
			socket.pause();
			cancelTimer();
			let meta: BridgeMeta;
			try { meta = decodeBridgeMeta(metaBytes); } catch { reject('bad bridge frame'); return; }
			opened = this.attach(exposure, socket, meta, rest);
		};
		prefixTimer = setTimeout(() => {
			cancelTimer();
			socket.removeListener('data', onData);
			reject('bridge frame timed out');
		}, this.deps.limits.acceptTimeoutMs);
		prefixTimer.unref();
		this.pendingTimers.add(prefixTimer);
		socket.on('data', onData);
		socket.resume();
	}

	private attach(exposure: Exposure, socket: net.Socket, meta: BridgeMeta, initial: Buffer): Stream | null {
		if (!exposure.alive || exposure.session.closed || !this.canAccept(exposure.session)) {
			socket.destroy();
			return null;
		}
		let id: number;
		try { id = exposure.session.allocateServerStream(); } catch { socket.destroy(); return null; }
		const inbound: P.InboundOpen = {
			exposure: exposure.id,
			kind: exposure.kind,
			targetPort: exposure.targetPort,
			peer: meta.peer,
			host: meta.host,
		};
		if (meta.method !== undefined) inbound.method = meta.method;
		if (meta.path !== undefined) inbound.path = meta.path;
		const session = exposure.session;
		this.inboundBySession.set(session, (this.inboundBySession.get(session) ?? 0) + 1);
		this.inboundTotal++;
		let done = false;
		const onDone = (): void => {
			if (done) return;
			done = true;
			const left = (this.inboundBySession.get(session) ?? 0) - 1;
			/* A zero entry still holds the Session, its socket, streams and gateway strongly. */
			if (left <= 0) this.inboundBySession.delete(session);
			else this.inboundBySession.set(session, left);
			this.inboundTotal = Math.max(0, this.inboundTotal - 1);
		};
		const stream = session.openInbound(id, socket, inbound, onDone, initial.length > 0 ? initial : undefined);
		if (stream === null) {
			onDone();
			socket.destroy();
		}
		return stream;
	}

	private canAccept(session: InboundSession): boolean {
		return (this.inboundBySession.get(session) ?? 0) < this.deps.limits.maxInboundPerSession && this.inboundTotal < this.deps.limits.maxInboundTotal;
	}

	private clearTimer(timer: ReturnType<typeof setTimeout> | null): void {
		if (timer === null) return;
		clearTimeout(timer);
		this.pendingTimers.delete(timer);
	}

	private destroyExposure(exposure: Exposure, reason: string): void {
		if (!exposure.alive) return;
		exposure.alive = false;
		this.byId.delete(exposure.id);
		if (exposure.label !== '') this.byLabel.delete(exposure.label);
		const owned = this.bySession.get(exposure.session);
		if (owned !== undefined) {
			owned.delete(exposure);
			if (owned.size === 0) this.bySession.delete(exposure.session);
		}
		if (!exposure.bound) exposure.rejectReady(coded('ENOTFOUND', 'the exposure closed before it was listening'));
		if (exposure.bridgePort > 0) this.deps.policy.releaseExposurePort(exposure.bridgePort);
		for (const socket of [...exposure.sockets]) socket.destroy();
		exposure.sockets.clear();
		this.closeServer(exposure.server, exposure.session.id);
		this.deps.log({ event: 'exposure-closed', session: exposure.session.id, kind: exposure.kind, targetPort: exposure.targetPort, reason });
	}

	private closeServer(server: net.Server, sessionId: string): void {
		const closed = new Promise<void>((resolve) => {
			let settled = false;
			const finish = (): void => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolve();
			};
			const timer = setTimeout(finish, 1_000);
			timer.unref();
			try {
				server.close(finish);
			} catch (error) {
				const code = (error as { code?: string } | null)?.code;
				if (code !== 'ERR_SERVER_NOT_RUNNING') this.deps.log({ event: 'exposure-close-error', session: sessionId, detail: messageOf(error) });
				finish();
			}
		});
		let tracked: Promise<void> | null = null;
		tracked = closed.then(() => {
			if (tracked !== null) this.pendingCloses.delete(tracked);
		});
		this.pendingCloses.add(tracked);
	}
}
