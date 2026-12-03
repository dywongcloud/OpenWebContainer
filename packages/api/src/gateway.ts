import type { GatewayInfo, UplinkOption } from './container/types';

/** Fixed reasons for a discovery that could not be used. No response text, URL or token is ever reported. */
export type GatewayUnavailableReason = 'http' | 'json' | 'shape' | 'network' | 'timeout' | 'aborted';

/** The three answers `/__owc/gateway/info` can produce, kept explicit so a badge can tell off from a loss. */
export type GatewayState =
    | { status: 'enabled'; info: GatewayInfo }
    | { status: 'disabled' }
    | { status: 'unavailable'; reason: GatewayUnavailableReason };

export interface DiscoverGatewayOptions {
    /** Absolute origin of the page's own server; passed explicitly by the caller. The old default (location.origin) is kept. */
    base?: string;
    /** Control path of the gateway. Default /__owc/gateway. */
    path?: string;
    /** Bound on one /info read. Default 3000. */
    timeoutMs?: number;
    /** Cancels the read, including the bounded re-read after a connection loss. */
    signal?: AbortSignal;
    /** Re-read /info once when the first attempt loses the connection. Default true. */
    reReadOnLoss?: boolean;
}

/** The token alphabet the gateway accepts as a WebSocket subprotocol; it also rules out header injection. */
const TOKEN_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{22,}$/;
const DEFAULT_TIMEOUT_MS = 3000;
const DEFAULT_PATH = '/__owc/gateway';

/** One origin, with no ambient state: a caller that omits base keeps the historical same-origin default. */
function originOf(base: string | undefined): string | undefined {
    if (base !== undefined) return base;
    if (typeof location !== 'undefined' && typeof location.origin === 'string') return location.origin;
    return undefined;
}

function controlPath(path: string | undefined): string {
    if (path === undefined) return DEFAULT_PATH;
    const trimmed = path.replace(/\/+$/, '');
    return trimmed.startsWith('/') ? trimmed : DEFAULT_PATH;
}

/** A URL on the caller's own origin, with no credentials, query or fragment, so no token can hide in it. */
function sameOriginUrl(target: string, base: string, protocols: string[]): URL | null {
    let url: URL;
    try {
        url = new URL(target, base);
    } catch {
        return null;
    }
    let origin: URL;
    try {
        origin = new URL(base);
    } catch {
        return null;
    }
    if (url.origin !== origin.origin || url.username !== '' || url.password !== ''
        || url.search !== '' || url.hash !== '' || protocols.indexOf(url.protocol) === -1) return null;
    return url;
}

/** Reads /info once. Total: every exception becomes a fixed reason, and no untrusted field is echoed. */
async function readInfo(base: string, path: string, timeoutMs: number, signal: AbortSignal | undefined): Promise<GatewayState> {
    const controller = new AbortController();
    let timedOut = false;
    const onAbort = (): void => { controller.abort(); };
    if (signal !== undefined) {
        if (signal.aborted) return { status: 'unavailable', reason: 'aborted' };
        signal.addEventListener('abort', onAbort);
    }
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
    try {
        const target = sameOriginUrl(path + '/info', base, ['http:', 'https:']);
        if (target === null) return { status: 'unavailable', reason: 'shape' };
        const response = await fetch(target.href, { cache: 'no-store', credentials: 'same-origin', signal: controller.signal });
        const contentType = response.headers.get('content-type');
        if (!response.ok) return { status: 'disabled' };
        if (contentType === null || contentType.toLowerCase().indexOf('application/json') === -1) return { status: 'disabled' };
        let payload: unknown;
        try {
            payload = await response.json();
        } catch {
            return { status: 'unavailable', reason: 'json' };
        }
        if (typeof payload !== 'object' || payload === null) return { status: 'unavailable', reason: 'shape' };
        const info = payload as Record<string, unknown>;
        if (info.enabled !== true || typeof info.ws !== 'string' || typeof info.token !== 'string'
            || !TOKEN_PATTERN.test(info.token)) return { status: 'unavailable', reason: 'shape' };
        const ws = sameOriginUrl(info.ws, base, ['http:', 'https:', 'ws:', 'wss:']);
        if (ws === null) return { status: 'unavailable', reason: 'shape' };
        ws.protocol = ws.protocol === 'https:' || ws.protocol === 'wss:' ? 'wss:' : 'ws:';
        /* The fetch endpoint is derived from the caller's explicit control path, never from the /info body. */
        const fetchUrl = sameOriginUrl(path + '/fetch', base, ['http:', 'https:']);
        if (fetchUrl === null) return { status: 'unavailable', reason: 'shape' };
        return { status: 'enabled', info: { url: ws.href, token: info.token, fetchUrl: fetchUrl.href } };
    } catch {
        if (signal !== undefined && signal.aborted) return { status: 'unavailable', reason: 'aborted' };
        if (timedOut) return { status: 'unavailable', reason: 'timeout' };
        return { status: 'unavailable', reason: 'network' };
    } finally {
        clearTimeout(timer);
        if (signal !== undefined) signal.removeEventListener('abort', onAbort);
    }
}

/**
 * A loss (a closed connection, a timeout while the gateway restarts) is answered by one fresh /info read: the
 * gateway mints a new token at every start, and a page that kept the old one could never reconnect. Nothing is
 * memoised, cached or logged; every call reaches the server with cache: 'no-store'.
 */
export async function inspectGateway(options: DiscoverGatewayOptions = {}): Promise<GatewayState> {
    const base = originOf(options.base);
    if (base === undefined) return { status: 'unavailable', reason: 'network' };
    const path = controlPath(options.path);
    const timeoutMs = typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? Math.floor(options.timeoutMs) : DEFAULT_TIMEOUT_MS;
    const first = await readInfo(base, path, timeoutMs, options.signal);
    if (first.status !== 'unavailable') return first;
    if (options.reReadOnLoss === false) return first;
    if (first.reason === 'aborted' || first.reason === 'shape' || (options.signal !== undefined && options.signal.aborted)) return first;
    const second = await readInfo(base, path, timeoutMs, options.signal);
    return second.status === 'enabled' ? second : first;
}

/** The documented embedder thunk `uplink: () => discoverGateway()` keeps working; the extra fetchUrl is gateway data. */
export async function discoverGateway(options: DiscoverGatewayOptions = {}): Promise<GatewayInfo | undefined> {
    const state = await inspectGateway(options);
    return state.status === 'enabled' ? state.info : undefined;
}

/** The same discovery narrowed to the gateway's WebSocket option, for embedders that want only the uplink. */
export async function discoverUplink(options: DiscoverGatewayOptions = {}): Promise<UplinkOption | undefined> {
    const info = await discoverGateway(options);
    if (info === undefined) return undefined;
    return { url: info.url, token: info.token, gatewayFetchUrl: info.fetchUrl };
}
