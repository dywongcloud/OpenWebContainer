/**
 * The container's way out of the browser: an uplink gives the virtual network real TCP connections, name resolution and
 * (optionally) publicly reachable servers through a gateway host. The hub talks to this interface only; GatewayClient (client.ts)
 * is the implementation that speaks owc-gw.v1 to a gateway over one WebSocket.
 */
import type { Connected, ExposeRequest, Exposed, FetchHead, FetchRequest, InboundOpen } from './protocol';

export interface UplinkConfig {
    /** ws:// or wss:// URL of the gateway's WebSocket, path included (for the playground: `ws://localhost:5173/__owc/gateway`). */
    url: string;
    /** The bearer token; it travels as a WebSocket subprotocol, never in the URL. */
    token: string;
    /** First pause before the gateway is tried again after it could not be reached; it doubles up to 30 s. Default 1000. */
    retryMs?: number;
}

/** A failure with the code a Node program would see on a real socket. */
export interface UplinkError {
    code: string;
    message: string;
}

export interface UplinkStreamHandlers {
    /** The gateway reached the destination; `info` names the real peer. */
    onConnected(info: Connected): void;
    onData(bytes: Uint8Array): void;
    /** The peer will send no more (a half close). */
    onEnd(): void;
    /** Exactly once, last. `error` is set when the stream ended badly, including a connect that never succeeded. */
    onClose(error?: UplinkError): void;
    /** Everything written has been sent to the gateway (the queue, which had held bytes back for credit, is empty): whoever was told to wait may write. */
    onDrain?(): void;
}

export interface UplinkStream {
    /** Queues bytes; they are sent as the gateway grants credit. The array must not be reused. */
    write(bytes: Uint8Array): void;
    /** Half close: sent after everything written before it. */
    end(): void;
    /**
     * Abandons the stream. The gateway ends its socket gracefully, so what was already sent still reaches the peer; `reset` aborts it
     * instead (the guest still held unread data, which is what makes a real socket send RST). The owner asked for it, so `onClose` is not called.
     */
    destroy(reset?: boolean): void;
    /** The owner took `bytes` of received data into the guest: the gateway may send that much more. */
    consumed(bytes: number): void;
    /** Bytes written that have not gone out yet (waiting for credit). */
    readonly queued: number;
}

/**
 * One streaming HTTP exchange on a FETCH wire stream. FETCH_HEAD arrives before any response DATA;
 * END and then CLOSE(Ok) terminate a successful exchange, FAIL an unsuccessful one. `consumed`
 * grants the gateway CREDIT for response bytes the owner has taken, and the window bounds what
 * the gateway may have in flight on this one stream.
 */
export interface UplinkFetchHandlers {
    onHead(head: FetchHead): void;
    onData(bytes: Uint8Array): void;
    onEnd(): void;
    /** Exactly once, last. `error` is set when the exchange ended badly. */
    onClose(error?: UplinkError): void;
    onDrain?(): void;
}

export interface UplinkFetch {
    /** Queues request-body bytes; sent as DATA frames when the gateway grants credit. The array must not be reused. */
    write(bytes: Uint8Array): void;
    /** Half close of the request body: END is sent after everything written before it. */
    end(): void;
    /** Abandons the exchange with CLOSE; `reset` aborts it instead. The owner asked for it, so onClose is not called. */
    destroy(reset?: boolean): void;
    /** The owner took `bytes` of response DATA: the gateway may send that much more. */
    consumed(bytes: number): void;
    /** Request-body bytes written that have not gone out yet (waiting for credit). */
    readonly queued: number;
}

/** An inbound stream already has its peer: the gateway opened it, so CONNECTED is never sent for it. */
export type UplinkInboundHandlers = Omit<UplinkStreamHandlers, 'onConnected'>;

/** One gateway-opened connection to an exposure. The owner accepts or rejects it in the same turn; an undecided one is rejected. */
export interface UplinkInbound {
    /** What the gateway reported about the peer and the request. Its id, host and port are gateway-minted. */
    readonly open: InboundOpen;
    /** Accepts once, sends an empty ACCEPT and returns the relay stream; a second call returns the same stream. */
    accept(handlers: UplinkInboundHandlers): UplinkStream;
    /** Declines once with CLOSE(Reset); the owner is not told that the stream closed. */
    reject(): void;
}

/** The owner of one exposure. `onExposed` fires once per gateway session; `onClose` fires once for the exposure. */
export interface UplinkExposureHandlers {
    onInbound(inbound: UplinkInbound): void;
    onExposed(info: Exposed): void;
    onClose(error?: UplinkError): void;
}

/** The capability that owns an exposure's even control stream; its info is the gateway's current answer. */
export interface UplinkExposure {
    readonly info: Exposed;
    unexpose(): Promise<void>;
}

export interface Uplink {
    /** Opens a TCP connection to `host` (a name the gateway resolves, or an IP literal). Returns at once; the outcome arrives on `handlers`. */
    connect(host: string, port: number, family: 0 | 4 | 6, handlers: UplinkStreamHandlers): UplinkStream;
    /** Resolves `name` with the gateway's resolver. `rrtype` 0 asks for addresses; others are DNS type numbers (1 A, 28 AAAA, 33 SRV, 16 TXT, ...). */
    resolve(name: string, rrtype: number): Promise<unknown>;
    /** Optional streaming HTTP exchange on a FETCH stream; a typed legacy uplink need not implement it. Returns at once; the outcome arrives on `handlers`. */
    fetch?(request: FetchRequest, handlers: UplinkFetchHandlers): UplinkFetch;
    /** False while the gateway is known to be unreachable, so callers can fall back to what they did before. */
    available(): boolean;
    /** The features the current WELCOME advertised; an empty list before the first session opened. */
    features?(): readonly string[];
    close(): void;
    /** Asks the gateway to expose one container port. Only kind and targetPort are sent; the gateway mints every address, port, label and id. */
    expose(request: ExposeRequest, handlers: UplinkExposureHandlers): Promise<UplinkExposure>;
    /** Replaces the session configuration. A byte-equal value is a no-op; null closes the uplink. */
    reconfigure(config: UplinkConfig | null): void;
}
