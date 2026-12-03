/**
 * GatewayClient: the Uplink that speaks owc-gw.v1 to a gateway over one WebSocket (protocol.ts describes the frames).
 *
 * The socket opens when the first stream or query needs it and stays open while anything uses it; a lost connection fails every
 * stream on it with ECONNRESET, and the next use opens a new one. While the gateway is unreachable, uses fail at once with
 * ENETUNREACH (what the container reported before it had a gateway) and the client retries after a pause that doubles up to 30 s,
 * so a container with a dead gateway does not spend a handshake on every connect.
 *
 * Flow control is per stream: a stream may have the gateway's window of bytes in flight (writes wait in a queue for credit) and
 * grants credit back as its owner takes what arrived (`consumed`), so a guest that reads slowly slows only its own connection.
 */
import * as P from './protocol';
import type { Uplink, UplinkConfig, UplinkError, UplinkStream, UplinkStreamHandlers } from './types';

interface SocketLike {
    binaryType: string;
    readyState: number;
    send(data: ArrayBufferLike | ArrayBufferView): void;
    close(code?: number, reason?: string): void;
    onopen: ((event: unknown) => void) | null;
    onmessage: ((event: { data: unknown }) => void) | null;
    onerror: ((event: unknown) => void) | null;
    onclose: ((event: { code?: number }) => void) | null;
}
type SocketFactory = (url: string, protocols: string[]) => SocketLike;

const OPEN = 1;
const OPEN_TIMEOUT_MS = 10_000;
/** The gateway answers a name lookup in 5 s at the most; a lookup that has waited this long has no gateway to wait for. */
const RESOLVE_TIMEOUT_MS = 12_000;
const BACKOFF_START_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;

function errorFor(reason: number, detail: string, fallback: string): UplinkError {
    const code = P.ERRNO_CODE[reason] ?? 'ECONNRESET';
    return { code, message: detail !== '' ? detail : fallback };
}

class Stream implements UplinkStream {
    state: 'waiting' | 'connecting' | 'open' | 'closed' = 'waiting';
    sendCredit = 0;
    private readonly queue: Uint8Array[] = [];
    queued = 0;
    private endWanted = false;
    /** Bytes were held back for credit when write() returned: `onDrain` is owed when they have all gone out. */
    private blocked = false;
    private owed = 0;
    private creditScheduled = false;

    constructor(readonly id: number, readonly host: string, readonly port: number, readonly family: 0 | 4 | 6,
        readonly handlers: UplinkStreamHandlers, private readonly client: GatewayClient) {}

    write(bytes: Uint8Array): void {
        if (this.state === 'closed' || this.endWanted || bytes.length === 0) return;
        this.queue.push(bytes);
        this.queued += bytes.length;
        this.pump();
        if (this.queued > 0) this.blocked = true;
    }

    end(): void {
        if (this.state === 'closed' || this.endWanted) return;
        this.endWanted = true;
        this.pump();
    }

    destroy(reset = false): void {
        this.client.abandon(this, reset);
    }

    consumed(bytes: number): void {
        if (this.state === 'closed' || bytes <= 0) return;
        this.owed += bytes;
        if (this.creditScheduled) return;
        this.creditScheduled = true;
        queueMicrotask(() => {
            this.creditScheduled = false;
            const owed = this.owed;
            this.owed = 0;
            if (owed > 0 && this.state !== 'closed') this.client.sendFrame(P.Type.Credit, this.id, P.encodeCredit(owed));
        });
    }

    /** Sends what the credit allows; after the queue empties, the half close if one was asked for. */
    pump(): void {
        if (this.state !== 'open') return;
        const maxFrame = this.client.maxFrame;
        while (this.queue.length > 0 && this.sendCredit > 0) {
            const head = this.queue[0];
            const take = Math.min(head.length, maxFrame, this.sendCredit);
            this.client.sendFrame(P.Type.Data, this.id, take === head.length ? head : head.subarray(0, take));
            this.sendCredit -= take;
            this.queued -= take;
            if (take === head.length) this.queue.shift();
            else this.queue[0] = head.subarray(take);
        }
        if (this.queue.length === 0 && this.endWanted) {
            this.endWanted = false;
            this.client.sendFrame(P.Type.End, this.id);
        }
        if (this.blocked && this.queued === 0) {
            this.blocked = false;
            this.handlers.onDrain?.();
        }
    }
}

export class GatewayClient implements Uplink {
    private socket: SocketLike | null = null;
    private opening: Promise<void> | null = null;
    private welcome: P.Welcome | null = null;
    private readonly streams = new Map<number, Stream>();
    private readonly queries = new Map<number, { resolve(value: unknown): void; reject(error: UplinkError): void }>();
    private nextId = 2;
    private retryAt = 0;
    private backoff: number;
    private closed = false;
    private readonly makeSocket: SocketFactory;

    constructor(private readonly config: UplinkConfig, factory?: SocketFactory) {
        this.backoff = config.retryMs ?? BACKOFF_START_MS;
        this.makeSocket = factory ?? ((url, protocols) => new (globalThis as unknown as { WebSocket: new (url: string, protocols: string[]) => SocketLike }).WebSocket(url, protocols));
    }

    get maxFrame(): number {
        return this.welcome?.maxFrame ?? 16 * 1024;
    }

    available(): boolean {
        return !this.closed && Date.now() >= this.retryAt;
    }

    /** What the gateway announced when the session opened (null before the first connection). */
    session(): P.Welcome | null {
        return this.welcome;
    }

    connect(host: string, port: number, family: 0 | 4 | 6, handlers: UplinkStreamHandlers): UplinkStream {
        const stream = new Stream(this.allocate(), host, port, family, handlers, this);
        this.streams.set(stream.id, stream);
        void this.start(stream);
        return stream;
    }

    resolve(name: string, rrtype: number): Promise<unknown> {
        return new Promise<unknown>((resolve, reject) => {
            if (name.length === 0 || name.length > 253) {
                reject({ code: 'ENOTFOUND', message: `not a name a lookup can ask about (${name.length} characters)` } satisfies UplinkError);
                return;
            }
            const id = this.allocate();
            const timer = setTimeout(() => {
                if (this.queries.delete(id)) reject({ code: 'ETIMEOUT', message: 'the gateway did not answer the lookup' } satisfies UplinkError);
            }, RESOLVE_TIMEOUT_MS);
            this.queries.set(id, { resolve: (value) => { clearTimeout(timer); resolve(value); }, reject: (error) => { clearTimeout(timer); reject(error); } });
            this.ready().then(() => {
                if (!this.queries.has(id)) return;
                this.sendFrame(P.Type.Resolve, id, P.encodeResolve(rrtype, name));
            }, (error: UplinkError) => {
                this.queries.get(id)?.reject(error);
                this.queries.delete(id);
            });
        });
    }

    close(): void {
        this.closed = true;
        this.drop({ code: 'ECONNRESET', message: 'the gateway client was closed' });
    }

    private allocate(): number {
        const id = this.nextId;
        this.nextId += 2;
        if (this.nextId > 0xfffffffe) this.nextId = 2;
        return id;
    }

    private async start(stream: Stream): Promise<void> {
        try {
            await this.ready();
        } catch (error) {
            this.finish(stream, error as UplinkError);
            return;
        }
        if (stream.state !== 'waiting') return;
        if (this.streams.size > (this.welcome?.maxStreams ?? Infinity)) {
            this.finish(stream, { code: 'ENOBUFS', message: 'too many open connections through the gateway' });
            return;
        }
        stream.state = 'connecting';
        stream.sendCredit = this.welcome?.window ?? 65536;
        this.sendFrame(P.Type.Connect, stream.id, P.encodeConnect(stream.host, stream.port, stream.family));
    }

    /** Resolves once a session is open (WELCOME received); rejects with ENETUNREACH while the gateway cannot be reached. */
    private ready(): Promise<void> {
        if (this.socket !== null && this.socket.readyState === OPEN && this.welcome !== null) return Promise.resolve();
        if (this.closed) return Promise.reject({ code: 'ECONNRESET', message: 'the gateway client was closed' } satisfies UplinkError);
        if (this.opening !== null) return this.opening;
        if (Date.now() < this.retryAt) return Promise.reject({ code: 'ENETUNREACH', message: 'the gateway is unreachable (retrying shortly)' } satisfies UplinkError);
        const opening = new Promise<void>((resolve, reject) => {
            let settled = false;
            const failure = (message: string) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                this.retryAt = Date.now() + this.backoff;
                this.backoff = Math.min(this.backoff * 2, BACKOFF_MAX_MS);
                try { socket?.close(); } catch { /* not open */ }
                if (this.socket === socket) this.socket = null;
                this.welcome = null;
                reject({ code: 'ENETUNREACH', message } satisfies UplinkError);
            };
            let socket: SocketLike | null = null;
            const timer = setTimeout(() => failure('the gateway did not answer'), OPEN_TIMEOUT_MS);
            try {
                socket = this.makeSocket(this.config.url, [P.SUBPROTOCOL, P.TOKEN_SUBPROTOCOL_PREFIX + this.config.token]);
            } catch (error) {
                failure(`the gateway address is not usable: ${error instanceof Error ? error.message : String(error)}`);
                return;
            }
            socket.binaryType = 'arraybuffer';
            this.socket = socket;
            socket.onmessage = (event) => {
                const frame = event.data instanceof ArrayBuffer ? P.decodeFrame(new Uint8Array(event.data)) : ArrayBuffer.isView(event.data) ? P.decodeFrame(new Uint8Array(event.data.buffer, event.data.byteOffset, event.data.byteLength)) : null;
                if (frame === null) return;
                if (frame.type === P.Type.Welcome && !settled) {
                    settled = true;
                    clearTimeout(timer);
                    this.welcome = P.json<P.Welcome>(frame.payload);
                    this.backoff = this.config.retryMs ?? BACKOFF_START_MS;
                    this.retryAt = 0;
                    resolve();
                    return;
                }
                this.receive(frame);
            };
            socket.onerror = () => failure('the gateway refused or dropped the connection');
            socket.onclose = () => {
                if (!settled) return failure('the gateway refused or dropped the connection');
                if (this.socket === socket) this.lost();
            };
        });
        this.opening = opening;
        const clear = () => { if (this.opening === opening) this.opening = null; };
        opening.then(clear, clear);
        return opening;
    }

    /** The session ended under live streams. */
    private lost(): void {
        this.socket = null;
        this.welcome = null;
        this.drop({ code: 'ECONNRESET', message: 'the connection to the gateway was lost' });
    }

    private drop(error: UplinkError): void {
        const streams = [...this.streams.values()];
        this.streams.clear();
        for (const stream of streams) this.finish(stream, error, false);
        const queries = [...this.queries.values()];
        this.queries.clear();
        for (const query of queries) query.reject(error);
        if (this.closed && this.socket !== null) {
            try { this.socket.close(); } catch { /* already closed */ }
            this.socket = null;
        }
    }

    sendFrame(type: number, stream: number, payload?: Uint8Array | string): void {
        const socket = this.socket;
        if (socket === null || socket.readyState !== OPEN) return;
        try {
            socket.send(P.encodeFrame(type, stream, payload));
        } catch {
            // the socket is going away; its close handler reports it
        }
    }

    /** The owner gave up on a stream. */
    abandon(stream: Stream, reset = false): void {
        if (stream.state === 'closed') return;
        const wasLive = stream.state === 'connecting' || stream.state === 'open';
        stream.state = 'closed';
        this.streams.delete(stream.id);
        if (wasLive) this.sendFrame(P.Type.Close, stream.id, P.encodeReason(reset ? P.Reason.Reset : P.Reason.Voluntary));
    }

    private finish(stream: Stream, error: UplinkError | undefined, forget = true): void {
        if (stream.state === 'closed') return;
        stream.state = 'closed';
        if (forget) this.streams.delete(stream.id);
        stream.handlers.onClose(error);
    }

    private receive(frame: P.Frame): void {
        const query = this.queries.get(frame.stream);
        if (query !== undefined) {
            if (frame.type === P.Type.Resolved) {
                this.queries.delete(frame.stream);
                query.resolve(P.json(frame.payload));
            } else if (frame.type === P.Type.Fail) {
                this.queries.delete(frame.stream);
                const { reason, detail } = P.decodeReason(frame.payload);
                const named = /^(E[A-Z0-9_]+) (.*)$/s.exec(detail);
                query.reject(named !== null ? { code: named[1], message: named[2] } : errorFor(reason, detail, 'name resolution failed'));
            }
            return;
        }
        const stream = this.streams.get(frame.stream);
        if (stream === undefined) return;
        switch (frame.type) {
            case P.Type.Connected:
                if (stream.state !== 'connecting') return;
                stream.state = 'open';
                stream.handlers.onConnected(P.json<P.Connected>(frame.payload));
                stream.pump();
                return;
            case P.Type.Data:
                if (stream.state === 'open') stream.handlers.onData(frame.payload);
                return;
            case P.Type.Credit:
                stream.sendCredit += P.decodeCredit(frame.payload);
                stream.pump();
                return;
            case P.Type.End:
                if (stream.state === 'open') stream.handlers.onEnd();
                return;
            case P.Type.Close: {
                const { reason, detail } = P.decodeReason(frame.payload);
                const clean = reason === P.Reason.Ok || reason === P.Reason.Voluntary;
                this.finish(stream, clean && stream.state === 'open' ? undefined : errorFor(reason, detail, 'the connection was closed by the gateway'));
                return;
            }
            case P.Type.Fail: {
                const { reason, detail } = P.decodeReason(frame.payload);
                this.finish(stream, errorFor(reason, detail, 'the gateway could not connect'));
                return;
            }
            default:
                return;
        }
    }
}
