/*
 * Inbound uplink client checks against a fake owc-gw.v1 gateway WebSocket server (the `ws` dependency of packages/gateway).
 * `tsx scripts/check-uplink-inbound.mts` in packages/core prints CHECK PASS/FAIL lines and exits 1 when a check fails.
 *
 * The fake gateway mints every exposure id, host, port and label. No token is written into a file, URL, frame, log line or
 * check message: it is generated in memory and travels only as a WebSocket subprotocol.
 */
import { randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { GatewayClient } from '../src/network/uplink/client.ts';
import * as P from '../src/network/uplink/protocol.ts';
import type {
    UplinkError, UplinkExposure, UplinkExposureHandlers, UplinkInbound, UplinkInboundHandlers, UplinkStream,
} from '../src/network/uplink/types.ts';

/* ws is installed for packages/gateway, not for core; resolve it from that package without adding a dependency. */
const gatewayRequire = createRequire(new URL('../../gateway/src/server.ts', import.meta.url));

interface WsSocket {
    binaryType: string;
    readyState: number;
    onopen: ((event: unknown) => void) | null;
    onmessage: ((event: { data: unknown }) => void) | null;
    onerror: ((event: unknown) => void) | null;
    onclose: ((event: { code?: number }) => void) | null;
    send(data: ArrayBufferLike | ArrayBufferView, options?: { binary?: boolean }): void;
    close(code?: number, reason?: string): void;
    terminate(): void;
    on(event: 'message', listener: (data: unknown, isBinary: boolean) => void): void;
    on(event: 'close', listener: () => void): void;
    on(event: 'error', listener: (error: unknown) => void): void;
}
interface WsServer {
    on(event: 'listening', listener: () => void): void;
    on(event: 'connection', listener: (socket: WsSocket, request: IncomingMessage) => void): void;
    on(event: 'error', listener: (error: unknown) => void): void;
    address(): AddressInfo | string | null;
    close(done?: () => void): void;
}
interface WsModule {
    WebSocketServer: new (options: {
        host: string; port: number; perMessageDeflate: boolean;
        handleProtocols: (protocols: Set<string>) => string | false;
    }) => WsServer;
    WebSocket: new (url: string, protocols: string[]) => WsSocket;
}
const { WebSocketServer, WebSocket } = gatewayRequire('ws') as WsModule;

const failures: string[] = [];
function check(name: string, ok: boolean, detail = ''): void {
    console.log(`CHECK ${ok ? 'PASS' : 'FAIL'} ${name}${detail === '' ? '' : ' -- ' + detail}`);
    if (!ok) failures.push(name);
}
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
async function until(predicate: () => boolean, ms = 3000): Promise<boolean> {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (predicate()) return true; await sleep(5); }
    return predicate();
}
async function settle<T>(promise: Promise<T>): Promise<{ ok: boolean; value?: T; error?: UplinkError }> {
    try { return { ok: true, value: await promise }; }
    catch (error) { return { ok: false, error: error as UplinkError }; }
}
function payloadContains(payload: Uint8Array, needle: string): boolean {
    return new TextDecoder().decode(payload).includes(needle);
}

/** Sixteen lowercase RFC4648 base32 characters from ten random bytes. */
function base32Label(): string {
    const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
    let out = '';
    let bits = 0;
    let value = 0;
    for (const byte of randomBytes(10)) {
        value = ((value << 8) | byte) >>> 0;
        bits += 8;
        while (bits >= 5) {
            out += alphabet[(value >>> (bits - 5)) & 31];
            bits -= 5;
            value = bits === 0 ? 0 : (value & ((1 << bits) - 1)) >>> 0;
        }
    }
    return out;
}

interface RecordedFrame { connection: number; type: number; stream: number; payload: Uint8Array; }
interface ExposeRecord { connection: number; stream: number; request: P.ExposeRequest; keys: string[]; }
interface UnexposeRecord { connection: number; stream: number; id: number | null; }

class FakeGateway {
    readonly sockets: WsSocket[] = [];
    readonly frames: RecordedFrame[] = [];
    readonly exposeRecords: ExposeRecord[] = [];
    readonly unexposeRecords: UnexposeRecord[] = [];
    readonly tokenOffered: boolean[] = [];
    readonly closedConnections: number[] = [];
    welcomeFeatures: string[] = ['tcp', 'dns', 'inbound'];
    holdNextExpose = false;
    respondToUnexpose = true;
    unexposeCloseReason = P.Reason.Ok;
    port = 0;
    private wss: WsServer | null = null;
    private readonly exposureIds = new Map<string, number>();
    private exposureSeq = 100;

    async listen(): Promise<void> {
        const wss = new WebSocketServer({
            host: '127.0.0.1', port: 0, perMessageDeflate: false,
            handleProtocols: (protocols) => protocols.has(P.SUBPROTOCOL) ? P.SUBPROTOCOL : false,
        });
        this.wss = wss;
        wss.on('connection', (socket, request) => this.attach(socket, request));
        await new Promise<void>((resolve, reject) => {
            wss.on('listening', () => resolve());
            wss.on('error', reject);
        });
        const address = wss.address();
        if (address === null || typeof address === 'string') throw new Error('the fake gateway did not bind a TCP port');
        this.port = address.port;
    }

    private attach(socket: WsSocket, request: IncomingMessage): void {
        const connection = this.sockets.length;
        this.sockets.push(socket);
        const offered = String(request.headers['sec-websocket-protocol'] ?? '').split(',').map((entry) => entry.trim());
        this.tokenOffered.push(offered.some((entry) => entry.startsWith(P.TOKEN_SUBPROTOCOL_PREFIX) && entry.length > P.TOKEN_SUBPROTOCOL_PREFIX.length));
        socket.on('message', (data, isBinary) => this.onMessage(connection, data, isBinary));
        socket.on('close', () => { this.closedConnections.push(connection); });
        socket.on('error', () => {});
        const welcome: P.Welcome = {
            version: 1,
            session: `fake-${String(connection + 1)}`,
            window: 1024,
            maxFrame: 256,
            maxStreams: 64,
            features: [...this.welcomeFeatures],
            policy: { allowClasses: [], aliases: [] },
            publicBase: null,
        };
        this.send(connection, P.Type.Welcome, 0, JSON.stringify(welcome));
    }

    private onMessage(connection: number, data: unknown, isBinary: boolean): void {
        if (!isBinary) return;
        const bytes = Array.isArray(data) ? Buffer.concat(data as Buffer[]) : data instanceof ArrayBuffer ? new Uint8Array(data)
            : ArrayBuffer.isView(data) ? new Uint8Array((data as ArrayBufferView).buffer, (data as ArrayBufferView).byteOffset, (data as ArrayBufferView).byteLength)
            : null;
        if (bytes === null) return;
        const frame = P.decodeFrame(bytes);
        if (frame === null) return;
        const payload = new Uint8Array(frame.payload);
        this.frames.push({ connection, type: frame.type, stream: frame.stream, payload });
        if (frame.type === P.Type.Expose) {
            let request: P.ExposeRequest;
            try { request = P.json<P.ExposeRequest>(payload); } catch { return; }
            if (request === null || typeof request !== 'object') return;
            this.exposeRecords.push({ connection, stream: frame.stream, request, keys: Object.keys(request).sort() });
            let answer = true;
            if (this.holdNextExpose) { this.holdNextExpose = false; answer = false; }
            if (!answer) return;
            const id = ++this.exposureSeq;
            const key = `${connection}:${frame.stream}`;
            this.exposureIds.set(key, id);
            const label = base32Label();
            const info: P.Exposed = {
                id,
                kind: request.kind,
                targetPort: request.targetPort,
                host: `${label}.localhost`,
                port: this.port,
                url: request.kind === 'http' ? `http://${label}.localhost:${this.port}/` : null,
            };
            this.send(connection, P.Type.Exposed, frame.stream, JSON.stringify(info));
            return;
        }
        if (frame.type === P.Type.Unexpose) {
            const id = P.decodeExposureId(payload);
            this.unexposeRecords.push({ connection, stream: frame.stream, id });
            const expected = this.exposureIds.get(`${connection}:${frame.stream}`);
            if (this.respondToUnexpose && id !== null && id === expected) {
                this.send(connection, P.Type.Close, frame.stream, P.encodeReason(this.unexposeCloseReason));
            }
        }
    }

    send(connection: number, type: number, stream: number, payload?: Uint8Array | string): void {
        const socket = this.sockets[connection];
        if (socket === undefined) return;
        try { socket.send(P.encodeFrame(type, stream, payload), { binary: true }); }
        catch { /* the socket is gone */ }
    }

    sendInbound(connection: number, stream: number, open: P.InboundOpen): void {
        this.send(connection, P.Type.Inbound, stream, JSON.stringify(open));
    }

    framesOf(connection: number, type: number, stream?: number): RecordedFrame[] {
        return this.frames.filter((entry) => entry.connection === connection && entry.type === type && (stream === undefined || entry.stream === stream));
    }

    closeConnection(connection: number): void {
        const socket = this.sockets[connection];
        if (socket === undefined) return;
        try { socket.close(); } catch { try { socket.terminate(); } catch { /* already gone */ } }
    }

    async closeAll(): Promise<void> {
        for (const socket of this.sockets) { try { socket.terminate(); } catch { /* already gone */ } }
        const wss = this.wss;
        if (wss === null) return;
        await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
}

class InboundObserver implements UplinkInboundHandlers {
    readonly chunks: Uint8Array[] = [];
    ended = false;
    closed = false;
    closeCalls = 0;
    error: UplinkError | undefined;
    private stream: UplinkStream | null = null;
    private owed = 0;
    attach(stream: UplinkStream): void {
        this.stream = stream;
        if (this.owed > 0) { stream.consumed(this.owed); this.owed = 0; }
    }
    onData(bytes: Uint8Array): void {
        this.chunks.push(new Uint8Array(bytes));
        if (this.stream === null) this.owed += bytes.length;
        else this.stream.consumed(bytes.length);
    }
    onEnd(): void { this.ended = true; }
    onClose(error?: UplinkError): void { this.closed = true; this.closeCalls++; this.error = error; }
    text(): string { return Buffer.concat(this.chunks.map((part) => Buffer.from(part))).toString(); }
    write(text: string): void { this.stream?.write(new TextEncoder().encode(text)); }
    end(): void { this.stream?.end(); }
}

class ExposureObserver implements UplinkExposureHandlers {
    readonly exposed: P.Exposed[] = [];
    readonly closes: Array<UplinkError | undefined> = [];
    readonly inbounds: UplinkInbound[] = [];
    constructor(private readonly decide: (inbound: UplinkInbound) => void) {}
    onInbound(inbound: UplinkInbound): void { this.inbounds.push(inbound); this.decide(inbound); }
    onExposed(info: P.Exposed): void { this.exposed.push(info); }
    onClose(error?: UplinkError): void { this.closes.push(error); }
}

/** An in-process socket drives reentrant frames that a real WebSocket would deliver as later messages. */
class MemorySocket {
    binaryType = 'arraybuffer';
    readyState = 1;
    onopen: ((event: unknown) => void) | null = null;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onerror: ((event: unknown) => void) | null = null;
    onclose: ((event: { code?: number }) => void) | null = null;
    readonly sent: P.Frame[] = [];
    send(data: ArrayBufferLike | ArrayBufferView): void {
        const bytes = data instanceof Uint8Array ? data : new Uint8Array(data as ArrayBuffer);
        const frame = P.decodeFrame(bytes);
        if (frame !== null) this.sent.push({ type: frame.type, stream: frame.stream, payload: new Uint8Array(frame.payload) });
    }
    close(): void { this.readyState = 3; }
    emit(type: number, stream: number, payload?: Uint8Array | string): void {
        const bytes = P.encodeFrame(type, stream, payload);
        const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
        this.onmessage?.({ data: buffer });
    }
    framesOf(type: number, stream?: number): P.Frame[] {
        return this.sent.filter((frame) => frame.type === type && (stream === undefined || frame.stream === stream));
    }
}

function closeReason(frames: Array<{ payload: Uint8Array }>): number | null {
    const last = frames[frames.length - 1];
    return last === undefined ? null : P.decodeReason(last.payload).reason;
}

const tokenA = randomBytes(16).toString('hex');
const tokenB = randomBytes(16).toString('hex');
const gateway = new FakeGateway();
const clients: GatewayClient[] = [];
const socketFactory = (socketUrl: string, protocols: string[]): WsSocket => new WebSocket(socketUrl, protocols) as unknown as WsSocket;

try {
    await gateway.listen();
    const url = `ws://127.0.0.1:${gateway.port}/`;
    const client = new GatewayClient({ url, token: tokenA, retryMs: 20 }, socketFactory);
    clients.push(client);

    const primaryRelay = new InboundObserver();
    const secondaryRelay = new InboundObserver();
    let inboundMode: 'primary' | 'secondary' = 'primary';
    const primaryObserver = new ExposureObserver((inbound) => {
        const observer = inboundMode === 'primary' ? primaryRelay : secondaryRelay;
        observer.attach(inbound.accept(observer));
    });

    // ---- EXPOSE: client-supplied bind/port/label are dropped; the gateway's answer is passed through verbatim
    const primaryResult = await settle(client.expose({ kind: 'tcp', targetPort: 3000, bind: '0.0.0.0', port: 4444, label: 'chosen' }, primaryObserver));
    await until(() => gateway.exposeRecords.length === 1);
    const first = gateway.exposeRecords[0];
    const primaryConnection = first.connection;
    const primaryControl = first.stream;
    const handle: UplinkExposure | undefined = primaryResult.value;
    check('expose: resolves with the gateway-minted values', primaryResult.ok && handle !== undefined
        && handle.info.id > 0 && handle.info.kind === 'tcp' && handle.info.targetPort === 3000
        && typeof handle.info.host === 'string' && handle.info.port === gateway.port && handle.info.url === null,
        'shape only');
    check('expose: onExposed fires once for the first session', primaryObserver.exposed.length === 1 && primaryObserver.exposed[0].id === handle?.info.id, String(primaryObserver.exposed.length));
    check('expose: EXPOSE uses an even stream', primaryControl !== 0 && primaryControl % 2 === 0, String(primaryControl));
    check('expose: only kind and targetPort are sent', first.keys.join(',') === 'kind,targetPort'
        && first.request.kind === 'tcp' && first.request.targetPort === 3000, first.keys.join(','));
    check('handshake: the token is a subprotocol, not a URL', gateway.tokenOffered[primaryConnection] === true && !url.includes(tokenA), 'boolean only');
    check('welcome: inbound is advertised', client.session()?.features.includes('inbound') === true, 'session features');

    // ---- INBOUND + ACCEPT: byte-exact relay, credit accounting, half close and a clean close
    const open: P.InboundOpen = {
        exposure: handle?.info.id ?? 0, kind: 'tcp', targetPort: 3000,
        peer: { address: '127.0.0.1', port: 54321 }, host: 'unit.localhost',
    };
    inboundMode = 'primary';
    gateway.sendInbound(primaryConnection, 3, open);
    await until(() => gateway.framesOf(primaryConnection, P.Type.Accept, 3).length === 1);
    const acceptFrames = gateway.framesOf(primaryConnection, P.Type.Accept, 3);
    check('inbound: onInbound reports the gateway-minted exposure', primaryObserver.inbounds.length === 1
        && primaryObserver.inbounds[0].open.exposure === handle?.info.id, String(primaryObserver.inbounds.length));
    check('inbound: accept sends exactly one empty ACCEPT on the odd stream', acceptFrames.length === 1 && acceptFrames[0].payload.length === 0, String(acceptFrames.length));
    check('inbound: no CONNECTED is sent for an inbound stream', gateway.framesOf(primaryConnection, P.Type.Connected, 3).length === 0, '0');
    gateway.send(primaryConnection, P.Type.Data, 3, new TextEncoder().encode('ping'));
    await until(() => primaryRelay.text() === 'ping');
    check('inbound: gateway DATA reaches the owner byte-exactly', primaryRelay.text() === 'ping', String(primaryRelay.chunks.length));
    await until(() => gateway.framesOf(primaryConnection, P.Type.Credit, 3).length > 0);
    const credit = gateway.framesOf(primaryConnection, P.Type.Credit, 3)[0];
    check('inbound: consumed() grants exactly the bytes taken', P.decodeCredit(credit.payload) === 4, String(P.decodeCredit(credit.payload)));
    primaryRelay.write('pong');
    await until(() => gateway.framesOf(primaryConnection, P.Type.Data, 3).length > 0);
    const written = gateway.framesOf(primaryConnection, P.Type.Data, 3)[0];
    check('inbound: owner DATA reaches the gateway byte-exactly', Buffer.from(written.payload).toString() === 'pong', String(written.payload.length));
    gateway.send(primaryConnection, P.Type.Credit, 3, P.encodeCredit(4));
    await sleep(10);
    check('inbound: credit at the window is accepted', gateway.framesOf(primaryConnection, P.Type.Close, 3).length === 0, 'no protocol close');
    gateway.send(primaryConnection, P.Type.End, 3);
    await until(() => primaryRelay.ended);
    check('inbound: END is reported as a half close', primaryRelay.ended, 'true');
    primaryRelay.end();
    await until(() => gateway.framesOf(primaryConnection, P.Type.End, 3).length > 0);
    check('inbound: end() sends END on the same odd stream', gateway.framesOf(primaryConnection, P.Type.End, 3).length === 1, '1');
    gateway.send(primaryConnection, P.Type.Close, 3, P.encodeReason(P.Reason.Ok));
    await until(() => primaryRelay.closed);
    check('inbound: CLOSE(Ok) closes the stream cleanly, once', primaryRelay.closed && primaryRelay.error === undefined && primaryRelay.closeCalls === 1, String(primaryRelay.closeCalls));

    // ---- untrusted INBOUND frames are refused, including an INBOUND on an existing even control stream
    gateway.sendInbound(primaryConnection, primaryControl, open);
    gateway.sendInbound(primaryConnection, 3, open);
    gateway.sendInbound(primaryConnection, 5, { ...open, exposure: 999999 });
    gateway.send(primaryConnection, P.Type.Inbound, 7, '{bad json');
    gateway.sendInbound(primaryConnection, 9, { ...open, targetPort: 9999 });
    await until(() => gateway.framesOf(primaryConnection, P.Type.Close, primaryControl).length > 0
        && gateway.framesOf(primaryConnection, P.Type.Close, 3).length > 0
        && gateway.framesOf(primaryConnection, P.Type.Close, 5).length > 0
        && gateway.framesOf(primaryConnection, P.Type.Close, 7).length > 0
        && gateway.framesOf(primaryConnection, P.Type.Close, 9).length > 0);
    const resetEven = closeReason(gateway.framesOf(primaryConnection, P.Type.Close, primaryControl));
    const resetDuplicate = closeReason(gateway.framesOf(primaryConnection, P.Type.Close, 3));
    const resetUnknown = closeReason(gateway.framesOf(primaryConnection, P.Type.Close, 5));
    const resetMalformed = closeReason(gateway.framesOf(primaryConnection, P.Type.Close, 7));
    const resetMismatch = closeReason(gateway.framesOf(primaryConnection, P.Type.Close, 9));
    check('inbound: even, duplicate, unknown, malformed and mismatched INBOUND all get CLOSE(Reset)',
        resetEven === P.Reason.Reset && resetDuplicate === P.Reason.Reset && resetUnknown === P.Reason.Reset
        && resetMalformed === P.Reason.Reset && resetMismatch === P.Reason.Reset,
        'five reasons');
    check('inbound: no refused frame reached onInbound', primaryObserver.inbounds.length === 1, String(primaryObserver.inbounds.length));

    // ---- UNEXPOSE on the same even stream, with a live inbound stream to tear down
    inboundMode = 'secondary';
    gateway.sendInbound(primaryConnection, 11, open);
    await until(() => gateway.framesOf(primaryConnection, P.Type.Accept, 11).length === 1);
    const unexpose = await settle(handle!.unexpose());
    await until(() => gateway.unexposeRecords.length >= 1);
    const unexposeRecord = gateway.unexposeRecords[0];
    check('unexpose: UNEXPOSE carries the u32 exposure id on the SAME even control stream',
        unexposeRecord.stream === primaryControl && unexposeRecord.id === handle?.info.id, 'stream and id');
    check('unexpose: CLOSE(Ok) resolves the promise', unexpose.ok, 'resolved');
    check('unexpose: onClose fires once, clean', primaryObserver.closes.length === 1 && primaryObserver.closes[0] === undefined, String(primaryObserver.closes.length));
    check('unexpose: live inbound streams are destroyed with ECONNRESET', secondaryRelay.closed
        && secondaryRelay.error?.code === 'ECONNRESET', secondaryRelay.error?.code ?? 'none');
    await until(() => gateway.framesOf(primaryConnection, P.Type.Close, 11).length > 0, 1500);
    const teardownClose = gateway.framesOf(primaryConnection, P.Type.Close, 11).map((frame) => P.decodeReason(frame.payload).reason);
    check('unexpose: the inbound teardown sends CLOSE(Reset)', closeReason(gateway.framesOf(primaryConnection, P.Type.Close, 11)) === P.Reason.Reset, `reasons=${JSON.stringify(teardownClose)}`);
    const again = await settle(handle!.unexpose());
    check('unexpose: a second call is idempotent', again.ok && gateway.unexposeRecords.length === 1, String(gateway.unexposeRecords.length));

    // ---- CLOSE(Voluntary) also resolves UNEXPOSE; a gateway without the feature is ENOTSUP
    gateway.unexposeCloseReason = P.Reason.Voluntary;
    const voluntaryObserver = new ExposureObserver(() => {});
    const voluntaryResult = await settle(client.expose({ kind: 'http', targetPort: 8080 }, voluntaryObserver));
    const voluntaryUnexpose = voluntaryResult.value === undefined ? { ok: false } : await settle(voluntaryResult.value.unexpose());
    gateway.unexposeCloseReason = P.Reason.Ok;
    check('unexpose: CLOSE(Voluntary) resolves the promise', voluntaryResult.ok && voluntaryUnexpose.ok, 'resolved');
    check('expose: an http exposure carries a gateway URL', voluntaryResult.value?.info.url !== null
        && typeof voluntaryResult.value?.info.url === 'string', 'url present');

    gateway.welcomeFeatures = ['tcp', 'dns'];
    const clientNoInbound = new GatewayClient({ url, token: tokenA, retryMs: 20 }, socketFactory);
    clients.push(clientNoInbound);
    const noInboundResult = await settle(clientNoInbound.expose({ kind: 'tcp', targetPort: 5000 }, new ExposureObserver(() => {})));
    gateway.welcomeFeatures = ['tcp', 'dns', 'inbound'];
    check('expose: a gateway without the inbound feature rejects ENOTSUP', !noInboundResult.ok && noInboundResult.error?.code === 'ENOTSUP', noInboundResult.error?.code ?? 'none');
    clientNoInbound.close();

    // ---- a malformed EXPOSED payload is a handled EPROTO, not an uncaught message event
    const exposeBefore = gateway.framesOf(primaryConnection, P.Type.Expose).length;
    gateway.holdNextExpose = true;
    const badExposed = settle(client.expose({ kind: 'tcp', targetPort: 6000 }, new ExposureObserver(() => {})));
    await until(() => gateway.framesOf(primaryConnection, P.Type.Expose).length === exposeBefore + 1);
    const badControl = gateway.framesOf(primaryConnection, P.Type.Expose)[exposeBefore].stream;
    gateway.send(primaryConnection, P.Type.Exposed, badControl, '{bad json');
    const badResult = await badExposed;
    check('expose: malformed EXPOSED rejects with EPROTO', !badResult.ok && badResult.error?.code === 'EPROTO', badResult.error?.code ?? 'none');

    // ---- session loss: pending controls reject and every exposure gets one onClose
    const clientLoss = new GatewayClient({ url, token: tokenA, retryMs: 20 }, socketFactory);
    clients.push(clientLoss);
    const lossObserver1 = new ExposureObserver(() => {});
    const lossObserver2 = new ExposureObserver(() => {});
    const lossObserver3 = new ExposureObserver(() => {});
    const loss1 = await settle(clientLoss.expose({ kind: 'tcp', targetPort: 7001 }, lossObserver1));
    const loss2 = await settle(clientLoss.expose({ kind: 'tcp', targetPort: 7002 }, lossObserver2));
    const lossConnection = gateway.exposeRecords[gateway.exposeRecords.length - 1].connection;
    gateway.holdNextExpose = true;
    const pendingExpose = settle(clientLoss.expose({ kind: 'tcp', targetPort: 7003 }, lossObserver3));
    await until(() => gateway.framesOf(lossConnection, P.Type.Expose).length === 3);
    gateway.respondToUnexpose = false;
    const pendingUnexpose = loss2.value === undefined ? Promise.resolve({ ok: false, error: { code: 'EINVAL', message: 'no handle' } }) : settle(loss2.value.unexpose());
    await until(() => gateway.unexposeRecords.some((entry) => entry.connection === lossConnection));
    gateway.respondToUnexpose = true;
    gateway.closeConnection(lossConnection);
    await until(() => lossObserver1.closes.length === 1 && lossObserver2.closes.length === 1 && lossObserver3.closes.length === 1, 5000);
    const pendingExposeResult = await pendingExpose;
    const pendingUnexposeResult = await pendingUnexpose;
    check('loss: a pending EXPOSE rejects with ECONNRESET', !pendingExposeResult.ok && pendingExposeResult.error?.code === 'ECONNRESET', pendingExposeResult.error?.code ?? 'none');
    check('loss: a pending UNEXPOSE rejects with ECONNRESET', !pendingUnexposeResult.ok && pendingUnexposeResult.error?.code === 'ECONNRESET', pendingUnexposeResult.error?.code ?? 'none');
    check('loss: onClose fires exactly once per exposure', lossObserver1.closes.length === 1 && lossObserver2.closes.length === 1
        && lossObserver3.closes.length === 1 && lossObserver1.closes[0]?.code === 'ECONNRESET'
        && lossObserver2.closes[0]?.code === 'ECONNRESET' && lossObserver3.closes[0]?.code === 'ECONNRESET',
        'three exposures');
    check('loss: the socket is closed', gateway.closedConnections.includes(lossConnection), 'closed');
    clientLoss.close();

    // ---- reconfigure: byte-equal is a no-op; a changed token reconnects and re-EXPOSEs
    const clientR = new GatewayClient({ url, token: tokenA, retryMs: 20 }, socketFactory);
    clients.push(clientR);
    const rObserver = new ExposureObserver(() => {});
    const rResult = await settle(clientR.expose({ kind: 'http', targetPort: 8080 }, rObserver));
    const rHandle = rResult.value;
    const rFirstId = rHandle?.info.id ?? 0;
    const rConnection = gateway.exposeRecords[gateway.exposeRecords.length - 1].connection;
    const rControl = gateway.exposeRecords[gateway.exposeRecords.length - 1].stream;
    const connectionCount = gateway.sockets.length;
    clientR.reconfigure({ url, token: tokenA, retryMs: 20 });
    await sleep(60);
    check('reconfigure: byte-equal config is a no-op', gateway.sockets.length === connectionCount
        && gateway.framesOf(rConnection, P.Type.Expose).length === 1, String(gateway.sockets.length));
    clientR.reconfigure({ url, token: tokenB, retryMs: 20 });
    await until(() => rObserver.exposed.length === 2 && gateway.sockets.length > connectionCount, 5000);
    const newConnection = gateway.sockets.length - 1;
    const reExposes = gateway.framesOf(newConnection, P.Type.Expose);
    const reRecord = gateway.exposeRecords[gateway.exposeRecords.length - 1];
    check('reconfigure: the old socket closes and a new WELCOME arrives', gateway.closedConnections.includes(rConnection)
        && gateway.tokenOffered[newConnection] === true, 'old closed, new handshake');
    check('reconfigure: one re-EXPOSE on a new even stream, sanitized', reExposes.length === 1
        && reRecord.stream !== rControl && reRecord.keys.join(',') === 'kind,targetPort'
        && reRecord.request.kind === 'http' && reRecord.request.targetPort === 8080, String(reExposes.length));
    check('reconfigure: fresh gateway-minted id and URL replace the stale snapshot', rObserver.exposed.length === 2
        && rObserver.exposed[1].id !== rFirstId && rHandle?.info.id === rObserver.exposed[1].id
        && rObserver.exposed[1].url !== rObserver.exposed[0].url, 'new id and url');
    check('reconfigure: no onClose for a planned token refresh', rObserver.closes.length === 0, String(rObserver.closes.length));
    const noToken = gateway.frames.every((entry) => !payloadContains(entry.payload, tokenA) && !payloadContains(entry.payload, tokenB))
        && !url.includes(tokenA) && !url.includes(tokenB);
    check('secrets: no token in a frame, URL or check output', noToken, 'frames scanned');
    clientR.reconfigure(null);
    check('reconfigure: null closes the uplink and fires onClose once', rObserver.closes.length === 1
        && rObserver.closes[0]?.code === 'ECONNRESET' && !clientR.available(), String(rObserver.closes.length));

    // ---- deterministic reentrant frames: bounded pre-ACCEPT DATA, idempotent accept, reject, overflow and CONNECTED guard
    const mem = new MemorySocket();
    const clientM = new GatewayClient({ url: 'ws://memory.invalid/', token: tokenA, retryMs: 20 }, () => mem);
    clients.push(clientM);
    const relay = new InboundObserver();
    const overflow = new InboundObserver();
    let lastInbound: UplinkInbound | null = null;
    let activeInboundStream = 0;
    let mode: 'accept' | 'reject' | 'idle' | 'overflow' = 'accept';
    const memoryObserver = new ExposureObserver((inbound) => {
        lastInbound = inbound;
        if (mode === 'reject') { inbound.reject(); return; }
        if (mode === 'idle') return;
        if (mode === 'overflow') {
            mem.emit(P.Type.Data, activeInboundStream, new Uint8Array(10).fill(65));
            mem.emit(P.Type.Data, activeInboundStream, new Uint8Array(10).fill(66));
            overflow.attach(inbound.accept(overflow));
            return;
        }
        mem.emit(P.Type.Data, activeInboundStream, new TextEncoder().encode('early'));
        relay.attach(inbound.accept(relay));
    });
    const memoryWelcome: P.Welcome = {
        version: 1, session: 'memory', window: 16, maxFrame: 16, maxStreams: 64,
        features: ['tcp', 'dns', 'inbound'], policy: { allowClasses: [], aliases: [] }, publicBase: null,
    };
    const pendingM = clientM.expose({ kind: 'tcp', targetPort: 4000 }, memoryObserver);
    await until(() => mem.onmessage !== null);
    mem.emit(P.Type.Welcome, 0, JSON.stringify(memoryWelcome));
    await until(() => mem.framesOf(P.Type.Expose).length === 1);
    const memoryControl = mem.framesOf(P.Type.Expose)[0].stream;
    const memoryInfo: P.Exposed = { id: 777, kind: 'tcp', targetPort: 4000, host: 'unit.localhost', port: null, url: null };
    mem.emit(P.Type.Exposed, memoryControl, JSON.stringify(memoryInfo));
    const settledM = await settle(pendingM);
    check('memory: EXPOSED resolves a handle', settledM.ok && settledM.value?.info.id === 777, 'id 777');
    const memoryOpen: P.InboundOpen = {
        exposure: 777, kind: 'tcp', targetPort: 4000, peer: { address: '127.0.0.1', port: 1 }, host: 'unit.localhost',
    };
    mode = 'accept';
    activeInboundStream = 3;
    mem.emit(P.Type.Inbound, 3, JSON.stringify(memoryOpen));
    await until(() => relay.text() === 'early');
    check('memory: pre-ACCEPT DATA is buffered and flushed on accept', relay.text() === 'early', String(relay.chunks.length));
    check('memory: accept sends one empty ACCEPT', mem.framesOf(P.Type.Accept, 3).length === 1
        && mem.framesOf(P.Type.Accept, 3)[0].payload.length === 0, String(mem.framesOf(P.Type.Accept, 3).length));
    await until(() => mem.framesOf(P.Type.Credit, 3).length > 0);
    check('memory: credit follows the flushed DATA', P.decodeCredit(mem.framesOf(P.Type.Credit, 3)[0].payload) === 5, '5 bytes');
    lastInbound?.accept(relay);
    lastInbound?.reject();
    check('memory: accept is idempotent and reject after accept is a no-op', mem.framesOf(P.Type.Accept, 3).length === 1
        && mem.framesOf(P.Type.Close, 3).length === 0, 'one accept, no close');
    mem.emit(P.Type.Connected, 3, JSON.stringify({ family: 4, remoteAddress: '127.0.0.1', remotePort: 1, localAddress: '127.0.0.1', localPort: 2 }));
    check('memory: CONNECTED on an inbound stream is ignored by the onConnected guard', mem.framesOf(P.Type.Close, 3).length === 0
        && !relay.closed, 'no close');
    mode = 'reject';
    activeInboundStream = 5;
    mem.emit(P.Type.Inbound, 5, JSON.stringify(memoryOpen));
    check('memory: reject sends CLOSE(Reset) and no ACCEPT', closeReason(mem.framesOf(P.Type.Close, 5)) === P.Reason.Reset
        && mem.framesOf(P.Type.Accept, 5).length === 0, 'reset');
    mode = 'idle';
    activeInboundStream = 7;
    mem.emit(P.Type.Inbound, 7, JSON.stringify(memoryOpen));
    check('memory: an undecided inbound is rejected automatically', closeReason(mem.framesOf(P.Type.Close, 7)) === P.Reason.Reset
        && mem.framesOf(P.Type.Accept, 7).length === 0, 'reset');
    mode = 'overflow';
    activeInboundStream = 9;
    mem.emit(P.Type.Inbound, 9, JSON.stringify(memoryOpen));
    check('memory: pre-ACCEPT DATA beyond the window is EPROTO with no bytes delivered', overflow.chunks.length === 0
        && overflow.error?.code === 'EPROTO' && closeReason(mem.framesOf(P.Type.Close, 9)) === P.Reason.Protocol
        && mem.framesOf(P.Type.Accept, 9).length === 0, overflow.error?.code ?? 'none');
    check('memory: the exposure survived the refused inbound', memoryObserver.closes.length === 0, String(memoryObserver.closes.length));
} catch (error) {
    check('the inbound check ran to completion', false, error instanceof Error ? error.message : 'unknown failure');
} finally {
    for (const active of clients) { try { active.close(); } catch { /* already closed */ } }
    try { await gateway.closeAll(); } catch { /* the server already stopped */ }
}

console.log(failures.length === 0 ? '\nall checks passed' : `\n${failures.length} check(s) failed: ${failures.join('; ')}`);
process.exit(failures.length === 0 ? 0 : 1);
