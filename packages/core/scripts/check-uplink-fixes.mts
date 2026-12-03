/*
 * Regression checks for the three confirmed uplink-client findings (V4-1, V4-2, V4-3).
 * An in-memory SocketFactory stands in for the gateway, so no network, browser or token is used.
 * The two deadline checks run concurrently: the OPEN_TIMEOUT is 10 s and the control deadline 12 s.
 */
import { GatewayClient } from '../src/network/uplink/client.ts';
import * as P from '../src/network/uplink/protocol.ts';
import type { UplinkError, UplinkExposureHandlers, UplinkStreamHandlers } from '../src/network/uplink/types.ts';

const failures: string[] = [];
function check(name: string, ok: boolean, detail = ''): void {
    console.log(`CHECK ${ok ? 'PASS' : 'FAIL'} ${name}${detail === '' ? '' : ' -- ' + detail}`);
    if (!ok) failures.push(name);
}
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
async function until(predicate: () => boolean, ms = 2000): Promise<boolean> {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (predicate()) return true; await sleep(5); }
    return predicate();
}
async function settle<T>(promise: Promise<T>, ms = 20000): Promise<{ ok: boolean; error?: UplinkError }> {
    let timer: ReturnType<typeof setTimeout>;
    const bound = new Promise<{ ok: false; error: UplinkError }>((resolve) => {
        timer = setTimeout(() => resolve({ ok: false, error: { code: 'EDEADLINE', message: 'the promise did not settle' } }), ms);
    });
    const settled = (async () => {
        try { await promise; return { ok: true } as { ok: boolean; error?: UplinkError }; }
        catch (error) { return { ok: false, error: error as UplinkError }; }
    })();
    try { return await Promise.race([settled, bound]); }
    finally { clearTimeout(timer); }
}

const WELCOME: P.Welcome = {
    version: 1, session: 'regression', window: 1024, maxFrame: 256, maxStreams: 64,
    features: ['tcp', 'dns', 'inbound'], policy: { allowClasses: [], aliases: [] }, publicBase: null,
};
const TOKEN_A = 'abcdefghijklmnopqrstuvwxyz012345';
const TOKEN_B = 'zyxwvutsrqponmlkjihgfedcba987654';

interface SentFrame { type: number; stream: number; payload: Uint8Array; }
class FakeSocket {
    binaryType = 'arraybuffer';
    readyState = 1;
    onopen: ((event: unknown) => void) | null = null;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onerror: ((event: unknown) => void) | null = null;
    onclose: ((event: { code?: number }) => void) | null = null;
    readonly sent: SentFrame[] = [];
    closed = false;
    constructor(readonly url: string, readonly protocols: string[]) {}
    send(data: ArrayBufferLike | ArrayBufferView): void {
        const bytes = data instanceof ArrayBuffer ? new Uint8Array(data)
            : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        const frame = P.decodeFrame(bytes);
        if (frame !== null) this.sent.push({ type: frame.type, stream: frame.stream, payload: frame.payload });
    }
    deliver(type: number, stream: number, payload?: Uint8Array | string): void {
        if (this.onmessage === null) return;
        this.onmessage({ data: P.encodeFrame(type, stream, payload) });
    }
    close(): void {
        this.closed = true;
        this.readyState = 3;
        this.onclose?.({});
    }
    of(type: number, stream?: number): SentFrame[] {
        return this.sent.filter((frame) => frame.type === type && (stream === undefined || frame.stream === stream));
    }
}

function handlers() {
    const state = { exposes: 0, closes: 0, closeErrors: [] as UplinkError[], inbounds: 0, streamCloses: 0, streamCloseErrors: [] as UplinkError[] };
    const exposure: UplinkExposureHandlers = {
        onExposed: () => { state.exposes++; },
        onInbound: (capability) => { state.inbounds++; capability.reject(); },
        onClose: (error) => { state.closes++; if (error !== undefined) state.closeErrors.push(error); },
    };
    const stream: UplinkStreamHandlers = {
        onData: () => {}, onEnd: () => {},
        onClose: (error) => { state.streamCloses++; if (error !== undefined) state.streamCloseErrors.push(error); },
        onConnected: () => {},
    };
    return { state, exposure, stream };
}

/** V4-1: a reconfigure during a pending WELCOME must cancel the discarded handshake's OPEN_TIMEOUT. */
async function staleOpeningTimer(): Promise<void> {
    const sockets: FakeSocket[] = [];
    const client = new GatewayClient({ url: 'ws://gateway-a', token: TOKEN_A },
        (url, protocols) => { const socket = new FakeSocket(url, protocols); sockets.push(socket); return socket; });
    const first = handlers();
    const openedStream = client.connect('example.com', 443, 0, first.stream);
    await until(() => sockets.length === 1, 1000);
    check('V4-1: a connect opens the first handshake', sockets.length === 1);
    client.reconfigure({ url: 'ws://gateway-a', token: TOKEN_B });
    await until(() => sockets.length === 2, 1000);
    check('V4-1: reconfigure opens a second session', sockets.length === 2 && sockets[0].closed, `closed=${String(sockets[0]?.closed)}`);
    sockets[1].deliver(P.Type.Welcome, 0, JSON.stringify(WELCOME));
    await until(() => client.session() !== null, 1000);
    check('V4-1: the second session receives WELCOME', client.session()?.features.includes('inbound') === true);
    /* The discarded handshake's 10 s timer fires in this window; it must not erase the live WELCOME. */
    await sleep(10_400);
    check('V4-1: the stale OPEN_TIMEOUT does not erase the live WELCOME', client.session()?.features.includes('inbound') === true,
        `welcome=${client.session() === null ? 'null' : 'present'}`);
    check('V4-1: the stale timer does not disable the client', client.available() === true);
    const state = openedStream as unknown as { state: string };
    const live = client as unknown as { streams: Map<number, unknown> };
    openedStream.write(new Uint8Array([1]));
    check('V4-1: the pre-reconfigure stream was terminated by the config change',
        first.state.streamCloses === 1 && first.state.streamCloseErrors[0]?.code === 'ECONNRESET'
        && state.state === 'closed' && live.streams.size === 0
        && sockets[1].of(P.Type.Connect, 2).length === 0
        && sockets[1].of(P.Type.Data, 2).length === 0,
        `closes=${first.state.streamCloses} state=${state.state} live=${live.streams.size}`);
    client.close();
}

/** V4-2: an EXPOSE that never gets EXPOSED/Fail/CLOSE must settle with ETIMEDOUT and one onClose. */
async function controlRpcTimeout(): Promise<void> {
    const sockets: FakeSocket[] = [];
    const client = new GatewayClient({ url: 'ws://gateway-b', token: TOKEN_A },
        (url, protocols) => { const socket = new FakeSocket(url, protocols); sockets.push(socket); return socket; });
    const h = handlers();
    const pending = client.expose({ kind: 'tcp', targetPort: 3000 }, h.exposure);
    await until(() => sockets.length === 1, 1000);
    sockets[0].deliver(P.Type.Welcome, 0, JSON.stringify(WELCOME));
    await until(() => sockets[0].of(P.Type.Expose).length === 1, 1000);
    check('V4-2: EXPOSE was sent on the control stream', sockets[0].of(P.Type.Expose).length === 1);
    const result = await settle(pending);
    check('V4-2: the control RPC rejects with ETIMEDOUT', result.ok === false && result.error?.code === 'ETIMEDOUT', String(result.error?.code));
    check('V4-2: onClose is called exactly once', h.state.closes === 1, String(h.state.closes));
    const protocolClose = sockets[0].of(P.Type.Close).filter((frame) => P.decodeReason(frame.payload).reason === P.Reason.Protocol);
    check('V4-2: the client sends CLOSE(Protocol) to release the control', protocolClose.length === 1, String(protocolClose.length));
    client.close();
}

/** V4-3: a long-lived exposure must not grow an unbounded set of odd inbound ids. */
async function boundedInboundIds(): Promise<void> {
    const sockets: FakeSocket[] = [];
    const client = new GatewayClient({ url: 'ws://gateway-c', token: TOKEN_A },
        (url, protocols) => { const socket = new FakeSocket(url, protocols); sockets.push(socket); return socket; });
    const h = handlers();
    const pending = client.expose({ kind: 'tcp', targetPort: 3000 }, h.exposure);
    await until(() => sockets.length === 1, 1000);
    const socket = sockets[0];
    socket.deliver(P.Type.Welcome, 0, JSON.stringify(WELCOME));
    await until(() => socket.of(P.Type.Expose).length === 1, 1000);
    const controlStream = socket.of(P.Type.Expose)[0].stream;
    const exposureId = 900;
    socket.deliver(P.Type.Exposed, controlStream, JSON.stringify({
        id: exposureId, kind: 'tcp', targetPort: 3000, host: '127.0.0.1', port: 45000, url: null,
    }));
    const opened = await settle(pending);
    check('V4-3: the exposure is live', opened.ok === true, String(opened.error?.code));
    const open = (exposure: number): string => JSON.stringify({
        exposure, kind: 'tcp', targetPort: 3000, host: '127.0.0.1', peer: { address: '127.0.0.1', port: 41000 },
    });
    for (let index = 0; index < 600; index++) socket.deliver(P.Type.Inbound, 3 + index * 2, open(exposureId));
    await until(() => h.state.inbounds === 600, 2000);
    check('V4-3: 600 monotonic inbound ids are admitted', h.state.inbounds === 600, String(h.state.inbounds));
    const witness = client as unknown as { inboundHigh: number; inboundOutOfOrder: Set<number> };
    check('V4-3: the retained id state is bounded', witness.inboundHigh >= 1201 && witness.inboundOutOfOrder.size <= 256,
        `high=${witness.inboundHigh} outOfOrder=${witness.inboundOutOfOrder.size}`);
    const duplicateBefore = socket.of(P.Type.Close, 3).length;
    socket.deliver(P.Type.Inbound, 3, open(exposureId));
    check('V4-3: a reused old id is refused with CLOSE(Reset)', socket.of(P.Type.Close, 3).length > duplicateBefore
        && socket.of(P.Type.Close, 3).some((frame) => P.decodeReason(frame.payload).reason === P.Reason.Reset));
    socket.deliver(P.Type.Inbound, 1301, open(exposureId));
    check('V4-3: a fresh higher id is still admitted', h.state.inbounds === 601, String(h.state.inbounds));
    client.close();
}

/** F3-1: a superseded reconnect must not drop the newest session's desired exposures. */
async function supersededReconnect(): Promise<void> {
    const sockets: FakeSocket[] = [];
    const client = new GatewayClient({ url: 'ws://gateway-d', token: TOKEN_A },
        (url, protocols) => { const socket = new FakeSocket(url, protocols); sockets.push(socket); return socket; });
    const h = handlers();
    const pending = client.expose({ kind: 'http', targetPort: 8080 }, h.exposure);
    await until(() => sockets.length === 1, 1000);
    sockets[0].deliver(P.Type.Welcome, 0, JSON.stringify(WELCOME));
    await until(() => sockets[0].of(P.Type.Expose).length === 1, 1000);
    sockets[0].deliver(P.Type.Exposed, 2, JSON.stringify({ id: 700, kind: 'http', targetPort: 8080, host: 'a.localhost', port: 5173, url: 'http://a.localhost:5173/' }));
    const opened = await settle(pending);
    check('F3-1: the first exposure is live', opened.ok === true, String(opened.error?.code));
    /* Two changed reconfigures before the first new WELCOME. The superseded reconnect's
       rejection handler must not drop the surviving capability. */
    client.reconfigure({ url: 'ws://gateway-d', token: TOKEN_B });
    await until(() => sockets.length === 2, 1000);
    client.reconfigure({ url: 'ws://gateway-d', token: TOKEN_A });
    await until(() => sockets.length === 3, 1000);
    sockets[2].deliver(P.Type.Welcome, 0, JSON.stringify(WELCOME));
    await until(() => sockets[2].of(P.Type.Expose).length === 1, 1200);
    check('F3-1: the newest WELCOME re-EXPOSEs the surviving capability', sockets[2].of(P.Type.Expose).length === 1
        && h.state.closes === 0, `exposes=${sockets[2].of(P.Type.Expose).length} closes=${h.state.closes}`);
    client.close();
}

async function main(): Promise<void> {
    /* The two deadline witnesses overlap so the suite costs ~12 s, not ~22 s. */
    await Promise.all([staleOpeningTimer(), controlRpcTimeout()]);
    await boundedInboundIds();
    await supersededReconnect();
}

/* A missing control deadline must fail loudly instead of leaving Node to exit 0 with no handles. */
const watchdog = setTimeout(() => {
    console.log('CHECK FAIL harness: deadlines did not settle');
    console.log(`\n${failures.length + 1} check(s) failed`);
    process.exit(1);
}, 45000);

main().then(() => {
    clearTimeout(watchdog);
    console.log(failures.length === 0 ? '\nall checks passed' : `\n${failures.length} check(s) failed: ${failures.join('; ')}`);
    process.exit(failures.length === 0 ? 0 : 1);
}).catch((error: unknown) => {
    console.log(`CHECK FAIL harness: no uncaught exception -- ${error instanceof Error ? error.message : String(error)}`);
    console.log(`\n${failures.length + 1} check(s) failed`);
    process.exit(1);
});
