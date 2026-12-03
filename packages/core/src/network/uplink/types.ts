/**
 * The container's way out of the browser: an uplink gives the virtual network real TCP connections, name resolution and
 * (optionally) publicly reachable servers through a gateway host. The hub talks to this interface only; GatewayClient (client.ts)
 * is the implementation that speaks owc-gw.v1 to a gateway over one WebSocket.
 */
import type { Connected } from './protocol';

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



export interface Uplink {
    /** Opens a TCP connection to `host` (a name the gateway resolves, or an IP literal). Returns at once; the outcome arrives on `handlers`. */
    connect(host: string, port: number, family: 0 | 4 | 6, handlers: UplinkStreamHandlers): UplinkStream;
    /** Resolves `name` with the gateway's resolver. `rrtype` 0 asks for addresses; others are DNS type numbers (1 A, 28 AAAA, 33 SRV, 16 TXT, ...). */
    resolve(name: string, rrtype: number): Promise<unknown>;
    /** False while the gateway is known to be unreachable, so callers can fall back to what they did before. */
    available(): boolean;
    close(): void;
}
