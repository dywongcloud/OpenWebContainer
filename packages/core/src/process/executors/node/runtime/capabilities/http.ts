import { CapabilityContext, CapabilityHandler } from './types';
import { base64ToBytes, bytesToBase64, notifyGuestServer } from '../../../../../network/virtual/host-http';
import * as P from '../../../../../network/uplink/protocol';
import type { UplinkFetch, UplinkFetchHandlers } from '../../../../../network/uplink/types';

/** Request headers that a browser fetch refuses, or that describe the transport rather than the message. */
const TRANSPORT_HEADERS = new Set(['host', 'connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'content-length', 'upgrade', 'te', 'trailer', 'expect']);

/** Upper bound for one external request, from start to the last body byte. */
/* The host answers a guest request on the thread the guest runs on, so a guest that computes for a while
   without yielding holds the answer back by as long as it computes, and a short limit here turned a request
   made at the start of a Next.js compile -- whose Babel transforms hold the thread for tens of seconds -- into
   "timed out after 30000 ms" with the response already waiting. This is the limit undici gives a host Node's
   fetch (headersTimeout and bodyTimeout, 300 s); node:http and node:https have none of their own. */
const FETCH_TIMEOUT_MS = 300000;

/** The buffered endpoint refuses JSON over 16 MiB (413); neither direction of this capability exceeds it. */
const GATEWAY_JSON_LIMIT_BYTES = P.MAX_FETCH_JSON_BYTES;

/** The bearer token is a HEADER value. It is never a URL component, a guest env var or a log field. */
const GATEWAY_TOKEN_HEADER = 'x-owc-gateway-token';

/** The token alphabet the gateway accepts as a WebSocket subprotocol; it also rules out header injection. */
const BEARER_TOKEN_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{22,}$/;
/** An RFC 9110 token: a header name or a method made of these cannot smuggle a new line into a request. */
const HTTP_TOKEN_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
/** Base64 with optional padding; an empty body is the empty string. */
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;
const FORBIDDEN_HEADER_VALUE = /[\r\n\u0000]/;
/** Our own routing namespace never reaches the upstream; a guest cannot choose it for a forwarded request. */
const INTERNAL_HEADER_PREFIX = 'x-owc-';
/** TLS options of the guest's https.request (guest/modules/http.ts HTTPS_TLS_KEYS, stream-only keys omitted). */
const PRIVATE_TLS_OPTIONS = Object.freeze([
    'tls', 'ca', 'cert', 'key', 'pfx', 'passphrase', 'ciphers', 'ecdhCurve', 'minVersion', 'maxVersion',
    'secureProtocol', 'secureContext', 'rejectUnauthorized', 'servername', 'checkServerIdentity',
    'ALPNProtocols', 'honorCipherOrder', 'sigalgs', 'allowPartialTrustChain', 'session',
]);
const URL_FIELDS = Object.freeze(['gatewayFetchUrl', 'fetchUrl', 'url']);
const TOKEN_FIELDS = Object.freeze(['gatewayFetchToken', 'token']);
const MAX_BYTES_FIELDS = Object.freeze(['gatewayFetchMaxBytes', 'maxBytes']);
const TIMEOUT_FIELDS = Object.freeze(['gatewayFetchTimeoutMs', 'timeoutMs']);

export interface FetchArgs {
    url: string;
    method?: string;
    headers?: Record<string, unknown>;
    body?: string | null;
}

export interface RouteDecision {
    mode: 'browser' | 'gateway';
    reason: string;
}

/**
 * Explicit host-side configuration for POST /__owc/gateway/fetch. Declared here, not in services.ts,
 * because this capability is its only consumer and the page wiring passes it as an explicit value.
 * The token comes from this object only: never from the per-process env, a URL or a shared cache.
 */
export interface GatewayFetchConfig {
    /** Absolute http(s) URL of the endpoint. Credentials, a query and a fragment are refused. */
    gatewayFetchUrl: string;
    /** Bearer token, sent only in the x-owc-gateway-token HEADER. */
    gatewayFetchToken: string;
    /** Local JSON cap in bytes, clamped to GATEWAY_JSON_LIMIT_BYTES. */
    gatewayFetchMaxBytes?: number;
    /** Local deadline in ms, clamped to FETCH_TIMEOUT_MS. */
    gatewayFetchTimeoutMs?: number;
}

/**
 * The shapes the page wiring can hand over. `discoverGateway()` already answers `{url, token, fetchUrl}`,
 * and the container option is named `gatewayFetchUrl`; a runtime check validates whichever is present.
 */
interface GatewayFetchConfigWire {
    gatewayFetchUrl?: unknown;
    fetchUrl?: unknown;
    url?: unknown;
    gatewayFetchToken?: unknown;
    token?: unknown;
    gatewayFetchMaxBytes?: unknown;
    maxBytes?: unknown;
    gatewayFetchTimeoutMs?: unknown;
    timeoutMs?: unknown;
}

/** Structural view of RuntimeServices: the optional field G5 may add, without importing its type here. */
interface GatewayFetchServices {
    gatewayFetch?: GatewayFetchConfigWire | null;
}

/** The guest-facing result shape: the same fields the browser path answers with. */
interface FetchResult {
    status: number;
    statusText: string;
    headers: Record<string, string | string[]>;
    body: string;
    url: string;
}

function portArg(value: unknown): number {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 65535) {
        throw Object.assign(new RangeError(`invalid port ${String(value)}`), { code: 'ERR_SOCKET_BAD_PORT' });
    }
    return value;
}

function failure(code: string, message: string, extra: Record<string, unknown> = {}): Error {
    return Object.assign(new Error(message), { code, ...extra });
}

/** One field of an untrusted object; a hostile getter cannot make a route decision throw. */
function readField(source: unknown, key: string): unknown {
    if (typeof source !== 'object' || source === null) return undefined;
    try {
        return (source as Record<string, unknown>)[key];
    } catch {
        return undefined;
    }
}

function objectKeys(source: unknown): string[] {
    if (typeof source !== 'object' || source === null) return [];
    try {
        return Object.keys(source);
    } catch {
        return [];
    }
}

function headerTexts(value: unknown): string[] {
    const items = Array.isArray(value) ? value : [value];
    const out: string[] = [];
    for (const item of items) {
        if (item === undefined || item === null) continue;
        try {
            out.push(String(item));
        } catch {
            return [];
        }
    }
    return out;
}

/** Response headers as a plain object with lower-case names; set-cookie stays a list. */
function headerObject(headers: Headers): Record<string, string | string[]> {
    const out: Record<string, string | string[]> = {};
    headers.forEach((value, name) => {
        if (name !== 'set-cookie') out[name] = value;
    });
    const cookies = (headers as Headers & { getSetCookie?: () => string[] }).getSetCookie?.();
    if (cookies && cookies.length > 0) out['set-cookie'] = cookies;
    return out;
}

/**
 * Runs one request through the host's fetch. The host is asked not to follow: a redirect belongs to
 * the caller, which here is the guest's own fetch -- 'manual' and 'error' are its to answer, and a
 * 'follow' is a hop it takes itself -- so a 3xx and its Location have to reach it intact. A browser
 * cannot show a 3xx at all: it answers 'manual' with an opaque redirect, a status of 0 and no header,
 * so a host that hands one back is asked again, this time following, which is the only answer it has
 * for a redirect anyway.
 */
async function fetchExternal(args: FetchArgs): Promise<unknown> {
    let target: URL;
    try {
        target = new URL(String(args.url));
    } catch {
        throw failure('ERR_INVALID_URL', `Invalid URL: ${String(args.url)}`);
    }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
        throw failure('ERR_INVALID_PROTOCOL', `Protocol "${target.protocol}" not supported. Expected "http:" or "https:"`);
    }
    const method = (args.method ?? 'GET').toUpperCase();
    const headers = new Headers();
    for (const [name, value] of Object.entries(args.headers ?? {})) {
        if (TRANSPORT_HEADERS.has(name.toLowerCase())) continue;
        const values = Array.isArray(value) ? value : [value];
        for (const item of values) {
            try {
                headers.append(name, String(item));
            } catch {
                // a value the browser refuses is dropped, as fetch drops forbidden headers
            }
        }
    }
    const body = args.body === null || args.body === undefined || method === 'GET' || method === 'HEAD'
        ? undefined
        : base64ToBytes(args.body);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
        const init: RequestInit = { method, headers, body, redirect: 'manual', signal: controller.signal };
        let response = await fetch(target.href, init);
        /* nothing of the 3xx survived the host: take the answer it can give, the followed one */
        if (response.type === 'opaqueredirect' || response.status === 0) {
            response = await fetch(target.href, { ...init, redirect: 'follow' });
        }
        const bytes = new Uint8Array(await response.arrayBuffer());
        return {
            status: response.status,
            statusText: response.statusText,
            headers: headerObject(response.headers),
            body: bytesToBase64(bytes),
            url: response.url,
        };
    } catch (error) {
        if (controller.signal.aborted) {
            throw failure('ETIMEDOUT', `request to ${target.href} timed out after ${FETCH_TIMEOUT_MS} ms`, { syscall: 'read' });
        }
        if (error instanceof TypeError) {
            // the browser reports name resolution, TLS and CORS failures the same way
            throw failure('ENOTFOUND', `getaddrinfo ENOTFOUND ${target.hostname}`, {
                syscall: 'getaddrinfo',
                hostname: target.hostname,
                detail: 'the browser could not complete the request (name resolution, TLS or CORS)',
            });
        }
        throw failure('ECONNRESET', error instanceof Error ? error.message : String(error));
    } finally {
        clearTimeout(timer);
    }
}

/** A URL that the browser path can report on its own terms; null for everything it would reject. */
function parseFetchUrl(request: FetchArgs): URL | null {
    try {
        const target = new URL(String(readField(request, 'url')));
        if (target.protocol !== 'http:' && target.protocol !== 'https:') return null;
        return target;
    } catch {
        return null;
    }
}

/**
 * `OWC_HTTP_ROUTE_RULES='*.supabase.co=browser,api.cloudflare.com=gateway'` is a per-process
 * PREFERENCE, not an authorization: the gateway re-checks its own policy on every hop. Exact names
 * win as written; `*.example.com` names only subdomains of example.com; `*` is a whole-process
 * default. Anything malformed is skipped so rules can never stop a request from being classified.
 */
function routeRule(env: Record<string, string>, hostname: string): 'browser' | 'gateway' | null {
    const rules = readField(env, 'OWC_HTTP_ROUTE_RULES');
    if (typeof rules !== 'string' || rules.length === 0) return null;
    for (const entry of rules.split(',')) {
        const equals = entry.lastIndexOf('=');
        if (equals <= 0) continue;
        const pattern = entry.slice(0, equals).trim().toLowerCase();
        const mode = entry.slice(equals + 1).trim().toLowerCase();
        if (pattern === '' || (mode !== 'browser' && mode !== 'gateway')) continue;
        if (pattern === '*') return mode;
        if (pattern.startsWith('*.')) {
            const suffix = pattern.slice(1);
            if (hostname.length > suffix.length && hostname.endsWith(suffix)) return mode;
        } else if (pattern === hostname) {
            return mode;
        }
    }
    return null;
}

/** Signals a browser fetch cannot carry, or would answer with a blocked preflight or a lost stream. */
function forcedGatewayReason(request: FetchArgs): string | null {
    const headers = readField(request, 'headers');
    for (const name of objectKeys(headers)) {
        const lower = name.toLowerCase();
        const values = headerTexts(readField(headers, name));
        if ((lower === 'cookie' || lower === 'upgrade' || lower === 'expect') && values.some((item) => item.trim() !== '')) {
            return `forced:${lower}`;
        }
        if (lower === 'accept' && values.some((item) => item.toLowerCase().includes('text/event-stream'))) {
            return 'forced:event-stream';
        }
    }
    const methodValue = readField(request, 'method');
    const method = typeof methodValue === 'string' ? methodValue.toUpperCase() : 'GET';
    const bodyValue = readField(request, 'body');
    if ((method === 'GET' || method === 'HEAD') && typeof bodyValue === 'string' && bodyValue.length > 0) {
        return 'forced:get-with-body';
    }
    for (const key of objectKeys(request)) {
        const value = readField(request, key);
        if (PRIVATE_TLS_OPTIONS.includes(key) && value !== undefined && value !== null) return 'forced:tls-options';
    }
    return null;
}

/** An absent config is NOT a reason to try the browser instead: it is reported as EACCES by routeFetch. */
function gatewayDecision(reason: string, config: GatewayFetchConfig | null): RouteDecision {
    return config === null ? { mode: 'gateway', reason: 'no-config' } : { mode: 'gateway', reason };
}

/**
 * The one route decision. Pure and total: it reads only its three arguments, keeps no memo, consults
 * no container-wide env or origin cache, and every untrusted field is read defensively. `reason` is
 * a stable internal label, never a URL, a header value or a token. A gateway decision stands even
 * without a config so that a forced request is never silently replayed through the browser path.
 */
export function decideRoute(request: FetchArgs, env: Record<string, string>, config: GatewayFetchConfig | null): RouteDecision {
    const target = parseFetchUrl(request);
    if (target === null) return { mode: 'browser', reason: 'invalid-url' };
    const rule = routeRule(env, target.hostname.toLowerCase());
    if (rule === 'browser') return { mode: 'browser', reason: 'env-rule:browser' };
    if (rule === 'gateway') return gatewayDecision('env-rule:gateway', config);
    const forced = forcedGatewayReason(request);
    if (forced !== null) return gatewayDecision(forced, config);
    return { mode: 'browser', reason: 'default:browser' };
}

function stringField(source: GatewayFetchConfigWire, names: readonly string[]): string | null {
    for (const name of names) {
        const value = readField(source, name);
        if (typeof value === 'string' && value.length > 0) return value;
    }
    return null;
}

function numberField(source: GatewayFetchConfigWire, names: readonly string[]): number | null {
    for (const name of names) {
        const value = readField(source, name);
        if (typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value > 0) return value;
    }
    return null;
}

/**
 * Validates an explicit config object. A token is never taken from env, and the endpoint URL must
 * carry no credentials, query or fragment, so the token cannot be smuggled into a URL or a log.
 */
function normalizeGatewayConfig(source: unknown): GatewayFetchConfig | null {
    if (typeof source !== 'object' || source === null) return null;
    const wire = source as GatewayFetchConfigWire;
    const urlText = stringField(wire, URL_FIELDS);
    const token = stringField(wire, TOKEN_FIELDS);
    if (urlText === null || token === null || !BEARER_TOKEN_PATTERN.test(token)) return null;
    let endpoint: URL;
    try {
        endpoint = new URL(urlText);
    } catch {
        return null;
    }
    if (endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:') return null;
    if (endpoint.username !== '' || endpoint.password !== '' || endpoint.search !== '' || endpoint.hash !== '') return null;
    if (endpoint.hostname === '') return null;
    const maxBytesRaw = numberField(wire, MAX_BYTES_FIELDS);
    const timeoutRaw = numberField(wire, TIMEOUT_FIELDS);
    return {
        gatewayFetchUrl: endpoint.href,
        gatewayFetchToken: token,
        gatewayFetchMaxBytes: maxBytesRaw === null ? GATEWAY_JSON_LIMIT_BYTES : Math.min(maxBytesRaw, GATEWAY_JSON_LIMIT_BYTES),
        gatewayFetchTimeoutMs: timeoutRaw === null ? FETCH_TIMEOUT_MS : Math.min(timeoutRaw, FETCH_TIMEOUT_MS),
    };
}

/** Typed local view of ctx.services: the config is an explicit, per-container value or absent. */
function gatewayConfigOf(services: unknown): GatewayFetchConfig | null {
    let field: unknown;
    try {
        field = (services as GatewayFetchServices).gatewayFetch;
    } catch {
        return null;
    }
    const fromField = normalizeGatewayConfig(field);
    if (fromField !== null) return fromField;
    return normalizeGatewayConfig(services);
}

/** The just-enough shape of a GatewayClient that offers the streaming FETCH wire path. */
interface WireUplink {
    fetch(request: P.FetchRequest, handlers: UplinkFetchHandlers): UplinkFetch;
    features?(): readonly string[];
}

/**
 * The uplink is read from this capability's own services on every call, never from a global. A
 * gateway that does not advertise the `fetch` feature keeps the unchanged buffered POST arm: the
 * route decision and its EACCES invariant are exactly as they were.
 */
function streamingUplinkOf(services: unknown): WireUplink | null {
    try {
        const network = (services as { network?: { getUplink?: () => unknown } } | null)?.network;
        const uplink = network?.getUplink?.();
        if (typeof uplink !== 'object' || uplink === null) return null;
        const wire = uplink as Partial<WireUplink>;
        if (typeof wire.fetch !== 'function' || !wire.features?.().includes('fetch')) return null;
        return uplink as WireUplink;
    } catch {
        return null;
    }
}

/** A process whose env cannot be read has no rules; decideRoute still classifies the request. */
function capabilityEnv(context: CapabilityContext): Record<string, string> {
    try {
        const env = context.env();
        return typeof env === 'object' && env !== null ? env : {};
    } catch {
        return {};
    }
}

/** Headers as ordered pairs, with duplicates kept; our own namespace is never forwarded. */
function gatewayHeaderPairs(headers: unknown): Array<[string, string]> {
    const pairs: Array<[string, string]> = [];
    for (const name of objectKeys(headers)) {
        const lower = name.toLowerCase();
        if (lower.startsWith(INTERNAL_HEADER_PREFIX) || !HTTP_TOKEN_PATTERN.test(lower)) continue;
        for (const value of headerTexts(readField(headers, name))) {
            if (FORBIDDEN_HEADER_VALUE.test(value)) continue;
            pairs.push([name, value]);
        }
    }
    return pairs;
}

interface GatewayFetchPayload {
    method: string;
    url: string;
    headers: Array<[string, string]>;
    bodyBase64: string;
    redirect: 'manual';
    timeoutMs: number;
}

/** The exact frozen JSON request shape; 'manual' leaves every 3xx for the guest's own fetch to hop. */
function gatewayPayload(args: FetchArgs, target: URL, timeoutMs: number): GatewayFetchPayload {
    const methodValue = readField(args, 'method');
    const method = (typeof methodValue === 'string' && methodValue.length > 0 ? methodValue : 'GET').toUpperCase();
    if (!HTTP_TOKEN_PATTERN.test(method)) throw failure('EINVAL', 'the request method is not an HTTP token');
    const bodyValue = readField(args, 'body');
    const bodyBase64 = typeof bodyValue === 'string' ? bodyValue : '';
    if (!BASE64_PATTERN.test(bodyBase64)) throw failure('EINVAL', 'the request body is not base64');
    /* Base64 of n bytes is exactly 4 * ceil(n / 3) characters, including padding. An
       allowance of ceil(n * 4 / 3) is one character short for n not divisible by 3. */
    if (bodyBase64.length > 4 * Math.ceil(P.MAX_FETCH_BODY_BYTES / 3)) throw failure('ENOBUFS', 'the request body exceeds the gateway fetch cap');
    return {
        method,
        url: target.href,
        headers: gatewayHeaderPairs(readField(args, 'headers')),
        bodyBase64,
        redirect: 'manual',
        timeoutMs,
    };
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
    let length = 0;
    for (const part of parts) length += part.byteLength;
    const out = new Uint8Array(length);
    let offset = 0;
    for (const part of parts) {
        out.set(part, offset);
        offset += part.byteLength;
    }
    return out;
}

async function cancelBody(response: Response): Promise<void> {
    const body = response.body;
    if (body === null || body === undefined) return;
    try {
        await body.cancel();
    } catch {
        /* a stream that is already gone needs no cancellation */
    }
}

/** Reads at most `limit` bytes of JSON. A declared larger Content-Length is refused before reading. */
async function readBoundedJson(response: Response, limit: number): Promise<unknown> {
    const declared = response.headers.get('content-length');
    if (declared !== null) {
        const size = Number(declared);
        if (Number.isFinite(size) && size > limit) {
            await cancelBody(response);
            throw failure('ENOBUFS', 'the gateway fetch answer exceeds the JSON limit');
        }
    }
    let bytes: Uint8Array;
    const body = response.body;
    if (body === null || body === undefined) {
        /* A runtime with no incremental body offers only arrayBuffer(); the byte cap is still
           enforced before any of those bytes are decoded or parsed. */
        const buffer = await response.arrayBuffer();
        if (buffer.byteLength > limit) throw failure('ENOBUFS', 'the gateway fetch answer exceeds the JSON limit');
        bytes = new Uint8Array(buffer);
    } else {
        const reader = body.getReader();
        const parts: Uint8Array[] = [];
        let total = 0;
        try {
            for (;;) {
                const chunk = await reader.read();
                if (chunk.done) break;
                const part = chunk.value instanceof Uint8Array ? chunk.value : new Uint8Array(chunk.value);
                total += part.byteLength;
                if (total > limit) {
                    try {
                        await reader.cancel();
                    } catch {
                        /* a cancelled stream is already done */
                    }
                    throw failure('ENOBUFS', 'the gateway fetch answer exceeds the JSON limit');
                }
                parts.push(part);
            }
        } finally {
            try {
                reader.releaseLock();
            } catch {
                /* a cancelled stream has no lock to release */
            }
        }
        bytes = concatBytes(parts);
    }
    let text: string;
    try {
        text = new TextDecoder().decode(bytes);
    } catch {
        throw failure('ERR_OWC_GATEWAY_FETCH', 'the gateway fetch answer is not UTF-8 JSON');
    }
    try {
        return JSON.parse(text) as unknown;
    } catch {
        throw failure('ERR_OWC_GATEWAY_FETCH', 'the gateway fetch answer is not JSON');
    }
}

/** Response pairs become the same shape the browser path returns: repeated names and cookies as arrays. */
function pairHeaders(pairs: unknown): Record<string, string | string[]> {
    const out: Record<string, string | string[]> = Object.create(null);
    if (!Array.isArray(pairs)) return out;
    for (const pair of pairs) {
        if (!Array.isArray(pair) || pair.length < 2) continue;
        const nameValue: unknown = pair[0];
        const value: unknown = pair[1];
        if (typeof nameValue !== 'string' || typeof value !== 'string') continue;
        const lower = nameValue.toLowerCase();
        if (lower === '' || !HTTP_TOKEN_PATTERN.test(lower) || FORBIDDEN_HEADER_VALUE.test(value)) continue;
        const existing = out[lower];
        if (existing === undefined) out[lower] = lower === 'set-cookie' ? [value] : value;
        else if (Array.isArray(existing)) existing.push(value);
        else out[lower] = [existing, value];
    }
    return out;
}

/** The endpoint's own status, never the upstream status inside its JSON answer. */
function gatewayStatusErrno(status: number): string | undefined {
    switch (status) {
        case 400:
            return 'EINVAL';
        case 401:
        case 403:
        case 421:
            return 'EACCES';
        case 413:
            return 'ENOBUFS';
        case 502:
            return 'ECONNRESET';
        case 504:
            return 'ETIMEDOUT';
        default:
            return undefined;
    }
}

function gatewayAnswer(answer: unknown, fallbackUrl: string, maxBytes: number): FetchResult {
    if (typeof answer !== 'object' || answer === null) {
        throw failure('ERR_OWC_GATEWAY_FETCH', 'the gateway fetch answer is not an object');
    }
    const status = readField(answer, 'status');
    const statusText = readField(answer, 'statusText');
    const bodyBase64 = readField(answer, 'bodyBase64');
    const finalUrl = readField(answer, 'url');
    if (typeof status !== 'number' || !Number.isInteger(status) || status < 100 || status > 599) {
        throw failure('ERR_OWC_GATEWAY_FETCH', 'the gateway fetch answer has no HTTP status');
    }
    if (typeof statusText !== 'string') throw failure('ERR_OWC_GATEWAY_FETCH', 'the gateway fetch answer has no status text');
    if (typeof bodyBase64 !== 'string') throw failure('ERR_OWC_GATEWAY_FETCH', 'the gateway fetch answer has no body');
    if (bodyBase64.length > maxBytes) throw failure('ENOBUFS', 'the gateway fetch answer exceeds the JSON limit');
    if (!BASE64_PATTERN.test(bodyBase64)) throw failure('ERR_OWC_GATEWAY_FETCH', 'the gateway fetch answer body is not base64');
    return {
        status,
        statusText,
        headers: pairHeaders(readField(answer, 'headers')),
        body: bodyBase64,
        url: typeof finalUrl === 'string' && finalUrl.length > 0 ? finalUrl : fallbackUrl,
    };
}

function hasErrnoCode(error: unknown): boolean {
    return error instanceof Error && typeof (error as Error & { code?: unknown }).code === 'string';
}

/**
 * One POST to the buffered endpoint, one attempt. The token travels in a HEADER from config; the
 * upstream URL travels inside bounded JSON, where the gateway's own policy judges it. The endpoint's
 * error statuses are mapped to errno without ever echoing its body (which may carry a query or
 * credentials). No retry here, and none on the browser path after a TypeError.
 */
async function fetchGateway(args: FetchArgs, config: GatewayFetchConfig): Promise<unknown> {
    let target: URL;
    try {
        target = new URL(String(readField(args, 'url')));
    } catch {
        throw failure('ERR_INVALID_URL', 'Invalid URL');
    }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
        throw failure('ERR_INVALID_PROTOCOL', `Protocol "${target.protocol}" not supported. Expected "http:" or "https:"`);
    }
    const timeoutMs = Math.min(config.gatewayFetchTimeoutMs ?? FETCH_TIMEOUT_MS, FETCH_TIMEOUT_MS);
    const payload = gatewayPayload(args, target, timeoutMs);
    let text: string;
    try {
        text = JSON.stringify(payload);
    } catch {
        throw failure('EINVAL', 'the gateway fetch request could not be serialized');
    }
    const encoded = new TextEncoder().encode(text);
    const maxBytes = Math.min(config.gatewayFetchMaxBytes ?? GATEWAY_JSON_LIMIT_BYTES, GATEWAY_JSON_LIMIT_BYTES);
    if (encoded.length > maxBytes) throw failure('ENOBUFS', 'the gateway fetch request exceeds the JSON limit');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        let response: Response;
        try {
            const headers = new Headers();
            headers.set('content-type', 'application/json');
            headers.set('accept', 'application/json');
            headers.set(GATEWAY_TOKEN_HEADER, config.gatewayFetchToken);
            response = await fetch(config.gatewayFetchUrl, {
                method: 'POST',
                headers,
                body: encoded,
                redirect: 'error',
                cache: 'no-store',
                credentials: 'same-origin',
                signal: controller.signal,
            });
        } catch {
            if (controller.signal.aborted) {
                throw failure('ETIMEDOUT', `gateway fetch timed out after ${timeoutMs} ms`, { syscall: 'read' });
            }
            throw failure('ECONNRESET', 'the gateway fetch endpoint could not be reached');
        }
        const errno = gatewayStatusErrno(response.status);
        if (errno !== undefined) {
            await cancelBody(response);
            throw failure(errno, `gateway fetch endpoint answered ${response.status}`, { status: response.status, route: 'gateway' });
        }
        if (!response.ok) {
            await cancelBody(response);
            throw failure('ERR_OWC_GATEWAY_FETCH', `gateway fetch endpoint answered ${response.status}`, { status: response.status, route: 'gateway' });
        }
        let answer: unknown;
        try {
            answer = await readBoundedJson(response, maxBytes);
        } catch (error) {
            if (hasErrnoCode(error)) throw error;
            throw failure('ECONNRESET', 'the gateway fetch answer could not be read');
        }
        return gatewayAnswer(answer, target.href, maxBytes);
    } finally {
        clearTimeout(timer);
    }
}

/**
 * The streaming FETCH/FETCH_HEAD wire arm. The same `gatewayPayload` shape that the buffered POST
 * uses becomes a FetchRequest on one uplink stream: request bytes go through `write`/`end`, the
 * response arrives as FETCH_HEAD then DATA/END, and `consumed` grants CREDIT for every chunk. The
 * bearer token stays in the WebSocket subprotocol; no token, URL or header value is logged here.
 * A gateway without the `fetch` feature never reaches this arm: routeFetch keeps the buffered POST.
 */
function fetchWire(args: FetchArgs, config: GatewayFetchConfig, uplink: WireUplink): Promise<unknown> {
    let target: URL;
    try {
        target = new URL(String(readField(args, 'url')));
    } catch {
        throw failure('ERR_INVALID_URL', 'Invalid URL');
    }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
        throw failure('ERR_INVALID_PROTOCOL', `Protocol "${target.protocol}" not supported. Expected "http:" or "https:"`);
    }
    const timeoutMs = Math.min(config.gatewayFetchTimeoutMs ?? FETCH_TIMEOUT_MS, FETCH_TIMEOUT_MS);
    const payload = gatewayPayload(args, target, timeoutMs);
    const maxBytes = Math.min(config.gatewayFetchMaxBytes ?? GATEWAY_JSON_LIMIT_BYTES, GATEWAY_JSON_LIMIT_BYTES);
    const body = base64ToBytes(payload.bodyBase64);
    if (body.length > P.MAX_FETCH_BODY_BYTES) throw failure('ENOBUFS', 'the request body exceeds the gateway fetch cap');
    const request: P.FetchRequest = {
        method: payload.method, url: payload.url, headers: payload.headers,
        body: body.length > 0, redirect: 'manual', timeoutMs: payload.timeoutMs,
    };
    return new Promise<unknown>((resolve, reject) => {
        const parts: Uint8Array[] = [];
        let total = 0;
        let head: P.FetchHead | null = null;
        let finished = false;
        let handle: UplinkFetch | null = null;
        const timer = setTimeout(() => {
            settle(failure('ETIMEDOUT', `gateway fetch timed out after ${timeoutMs} ms`, { syscall: 'read' }), true);
        }, timeoutMs);
        function settle(error: Error | null, cancel: boolean, result?: unknown): void {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            if (cancel) handle?.destroy(true);
            if (error !== null) reject(error);
            else resolve(result);
        }
        const handlers: UplinkFetchHandlers = {
            onHead: (value) => { head = value; },
            onData: (bytes) => {
                if (finished) return;
                total += bytes.length;
                if (total > P.MAX_FETCH_BODY_BYTES) {
                    settle(failure('ENOBUFS', 'the streaming fetch answer exceeds the fetch cap'), true);
                    return;
                }
                parts.push(new Uint8Array(bytes));
                handle?.consumed(bytes.length);
            },
            onEnd: () => {
                if (head === null) {
                    settle(failure('ERR_OWC_GATEWAY_FETCH', 'the streaming fetch answer has no head'), true);
                    return;
                }
                const encoded = bytesToBase64(concatBytes(parts));
                if (encoded.length > maxBytes) {
                    settle(failure('ENOBUFS', 'the gateway fetch answer exceeds the JSON limit'), false);
                    return;
                }
                settle(null, false, {
                    status: head.status,
                    statusText: head.statusText,
                    headers: pairHeaders(head.headers),
                    body: encoded,
                    url: head.url !== '' ? head.url : target.href,
                });
            },
            onClose: (error) => {
                if (error !== undefined) {
                    settle(failure(error.code, `the streaming gateway fetch could not be completed (${error.code})`, { route: 'gateway' }), false);
                    return;
                }
                settle(failure('ECONNRESET', 'the streaming gateway fetch ended before its body'), false);
            },
        };
        try {
            handle = uplink.fetch(request, handlers);
            if (body.length > 0) handle.write(body);
            handle.end();
        } catch {
            settle(failure('ECONNRESET', 'the streaming gateway fetch could not be started'), false);
        }
    });
}

/**
 * One request, one route, one attempt. The browser arm is literally the existing fetchExternal; the
 * gateway arm is the streaming wire path when THIS session advertises `fetch`, otherwise the exact
 * buffered POST of before. A gateway decision without a config is EACCES, never a fallthrough to
 * the browser, and no decision input is silently dropped between the two gateway arms.
 */
function routeFetch(request: FetchArgs, env: Record<string, string>, config: GatewayFetchConfig | null, uplink: WireUplink | null): Promise<unknown> {
    const decision = decideRoute(request, env, config);
    if (decision.mode === 'browser') return fetchExternal(request);
    if (config === null) {
        throw failure('EACCES', 'the gateway fetch route was selected but no gateway fetch configuration was supplied', {
            route: 'gateway',
            reason: decision.reason,
        });
    }
    return uplink !== null ? fetchWire(request, config, uplink) : fetchGateway(request, config);
}

/** Host operations for the http area. Each one runs on behalf of the calling guest (ctx.pid). */
export const HTTP_CAPABILITIES: Record<string, CapabilityHandler> = {
    /** External request: decided once, then the browser's fetch, the streaming wire or the bounded POST. */
    'http.fetch': (args: FetchArgs, context: CapabilityContext) => routeFetch(args, capabilityEnv(context),
        gatewayConfigOf(context.services), streamingUplinkOf(context.services)),

    /** A guest http server bound its port on the hub: the container tracks it as a listening server. */
    'http.serverListening': (args, ctx) => {
        notifyGuestServer(ctx.services.network, 'listen', ctx.pid, portArg(args.port));
        return null;
    },

    /** A guest http server released its port. */
    'http.serverClosed': (args, ctx) => {
        notifyGuestServer(ctx.services.network, 'close', ctx.pid, portArg(args.port));
        return null;
    },
};
