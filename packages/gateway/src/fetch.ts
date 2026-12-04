/**
 * The gateway's HTTP fetch kernel. It is a BUFFERED kernel: one request body in, one response body out. Both the
 * buffered `POST <path>/fetch` endpoint and the streaming FETCH/FETCH_HEAD wire path call `executeFetch`; the wire
 * path (fetch-stream.ts) streams that bounded answer to the client over CREDIT, and this kernel has no frame state.
 *
 * The policy judges the URL, resolves it once, and the socket is opened to the ADDRESS the policy returned, never to the name again
 * (SNI is the original hostname). Every redirect hop is judged the same way, before any socket for that hop is opened. Nothing is
 * decompressed, recompressed, cached or shared between requests; duplicate Set-Cookie headers stay separate pairs. Errors and log
 * events never carry a URL, a query, credentials or the gateway token.
 */
import http from 'node:http';
import type { ClientRequest, IncomingMessage, OutgoingHttpHeaders } from 'node:http';
import https from 'node:https';
import type { RequestOptions } from 'node:https';
import net from 'node:net';
import type { Policy } from './policy.js';
import * as P from './protocol.js';

export interface FetchDeps {
	policy: Policy;
	resolveForConnect(host: string, family: 0 | 4 | 6, session: unknown, signal?: AbortSignal): Promise<Array<{ address: string; family: 4 | 6 }>>;
	limits: { maxFrame: number; connectTimeoutMs: number };
	log(event: Record<string, unknown>): void;
}

const MAX_REDIRECTS = 10;
const MAX_URL_LENGTH = 1024 * 1024;
/* Base64 of this raw body plus bounded headers fits inside P.MAX_FETCH_JSON_BYTES, which is the
   guest's JSON reader cap. A larger upstream answer is refused with ENOBUFS by the gateway itself,
   never answered 200 and then refused by the guest. */
const MAX_RESPONSE_BYTES = P.MAX_FETCH_BODY_BYTES;
const DEFAULT_TOTAL_TIMEOUT_MS = 300_000;
const HTTP_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const HOP_REQUEST = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'te', 'trailer', 'proxy-authenticate', 'proxy-authorization', 'expect', 'accept-encoding', 'host', 'content-length', 'x-owc-gateway-token']);
const HOP_RESPONSE = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'te', 'trailer', 'proxy-authenticate', 'proxy-authorization']);
const CREDENTIAL_HEADERS = new Set(['authorization', 'cookie', 'proxy-authorization', 'x-owc-gateway-token']);

function coded(code: string, message: string): Error {
	return Object.assign(new Error(message), { code });
}

/** `2130706433`, `0x7f.1`, `127.1`: spellings a resolver takes for a name that are not IP literals. */
function isNumericSpelling(name: string): boolean {
	return /^(?:0x[0-9a-f]+|\d+)(?:\.(?:0x[0-9a-f]+|\d+))*\.?$/i.test(name) && net.isIP(name) === 0;
}

/**
 * WHATWG URL silently turns `http://2130706433/` into `http://127.0.0.1/`, and `0x7f.1` into
 * `127.0.0.1`. Judging only `url.hostname` would therefore let a numeric spelling reach a resolver
 * that reads it differently. Inspect the RAW authority before any URL is constructed, and do it
 * again on every redirect hop (including protocol-relative `//host/...` locations).
 */
function assertRawHost(raw: string): void {
	const match = /^(?:[A-Za-z][A-Za-z0-9+.-]*:)?\/\/([^/?#]*)/.exec(raw);
	if (match === null) return;
	let authority = match[1];
	const at = authority.lastIndexOf('@');
	if (at >= 0) authority = authority.slice(at + 1);
	let host = authority;
	if (host.startsWith('[')) {
		const end = host.indexOf(']');
		if (end < 0) throw coded('EINVAL', 'invalid host name');
		host = host.slice(1, end);
	} else {
		const colon = host.lastIndexOf(':');
		if (colon >= 0) host = host.slice(0, colon);
	}
	if (isNumericSpelling(host)) throw coded('EPOLICY', 'a numeric spelling of an address is not a host name');
}

interface Judged {
	address: string;
	family: 4 | 6;
	port: number;
	hostname: string;
}

interface RawResponse {
	status: number;
	statusText: string;
	headers: Array<[string, string]>;
	location: string | null;
	body: Uint8Array;
}

interface Prepared {
	method: string;
	url: URL;
	headers: Array<[string, string]>;
	redirect: 'manual' | 'follow';
	timeoutMs: number;
	body: Uint8Array;
}

function prepare(deps: FetchDeps, request: P.FetchRequest, body: Uint8Array): Prepared {
	if (request === null || typeof request !== 'object') throw coded('EINVAL', 'invalid fetch request');
	if (typeof request.method !== 'string' || !HTTP_TOKEN.test(request.method)) throw coded('EINVAL', 'invalid method');
	if (typeof request.url !== 'string' || request.url.length === 0 || request.url.length > MAX_URL_LENGTH || /[\r\n\0]/.test(request.url)) throw coded('EINVAL', 'invalid url');
	assertRawHost(request.url);
	let url: URL;
	try { url = new URL(request.url); } catch { throw coded('EINVAL', 'invalid url'); }
	/* WHATWG percent-encoding expands a raw URL by up to 3x. Bound the expanded form too:
	   an unbounded url.href is echoed into the JSON answer and can push it over the cap. */
	if (url.href.length > MAX_URL_LENGTH) throw coded('EINVAL', 'invalid url');
	const redirect = request.redirect === 'follow' || request.redirect === 'manual' ? request.redirect : 'manual';
	if (!Array.isArray(request.headers)) throw coded('EINVAL', 'invalid headers');
	let headerBytes = 0;
	const headers: Array<[string, string]> = [];
	for (const entry of request.headers) {
		if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string' || typeof entry[1] !== 'string') throw coded('EINVAL', 'invalid header pair');
		const name = entry[0];
		const value = entry[1];
		headerBytes += name.length + value.length + 4;
		if (headerBytes > deps.limits.maxFrame) throw coded('EINVAL', 'too many header bytes');
		if (!HTTP_TOKEN.test(name) || /[\r\n\0]/.test(value)) throw coded('EINVAL', 'invalid header');
		headers.push([name, value]);
	}
	const timeoutMs = typeof request.timeoutMs === 'number' && Number.isFinite(request.timeoutMs)
		? Math.min(Math.max(Math.trunc(request.timeoutMs), 1), DEFAULT_TOTAL_TIMEOUT_MS)
		: DEFAULT_TOTAL_TIMEOUT_MS;
	if (body.length > MAX_RESPONSE_BYTES) throw coded('ENOBUFS', 'the request body is too large');
	return { method: request.method, url, headers, redirect, timeoutMs, body };
}

/** One policy decision for one hop. No socket is opened until this returns. */
async function judge(deps: FetchDeps, url: URL, signal?: AbortSignal): Promise<Judged> {
	if (url.protocol !== 'http:' && url.protocol !== 'https:') throw coded('EPOLICY', 'only http and https URLs are supported');
	if (url.username !== '' || url.password !== '') throw coded('EINVAL', 'credentials in a URL are not accepted');
	const hostname = url.hostname;
	if (hostname === '' || hostname.length > 253 || /[\r\n\0%]/.test(hostname)) throw coded('EINVAL', 'invalid host name');
	const bare = hostname.replace(/^\[|\]$/g, '');
	if (isNumericSpelling(bare)) throw coded('EPOLICY', 'a numeric spelling of an address is not a host name');
	const port = url.port === '' ? (url.protocol === 'https:' ? 443 : 80) : Number(url.port);
	if (!Number.isInteger(port) || port < 1 || port > 65535) throw coded('EINVAL', 'invalid port');
	const portVerdict = deps.policy.checkPort(port);
	if (portVerdict !== null) throw coded('EPOLICY', 'the port is refused by the gateway policy');
	const candidates = await deps.resolveForConnect(hostname, 0, null, signal);
	const verdict = deps.policy.evaluate(hostname, port, candidates);
	if (!verdict.ok) {
		deps.log({ event: 'fetch-refused', host: hostname, port, reason: 'policy' });
		throw coded('EPOLICY', 'the destination is refused by the gateway policy');
	}
	const first = verdict.candidates[0];
	if (first === undefined) throw coded('EPOLICY', 'the destination has no allowed address');
	return { address: first.address, family: first.family, port, hostname: bare };
}

function toOutgoing(pairs: Array<[string, string]>): OutgoingHttpHeaders {
	const out: OutgoingHttpHeaders = {};
	for (const [name, value] of pairs) {
		const key = name.toLowerCase();
		const existing = out[key];
		if (existing === undefined) out[key] = value;
		else if (Array.isArray(existing)) existing.push(value);
		else out[key] = [String(existing), value];
	}
	return out;
}

function responseHeaders(raw: string[]): Array<[string, string]> {
	const excluded = new Set(HOP_RESPONSE);
	for (let index = 0; index + 1 < raw.length; index += 2) {
		if ((raw[index] ?? '').toLowerCase() !== 'connection') continue;
		for (const token of (raw[index + 1] ?? '').split(',')) {
			const name = token.trim().toLowerCase();
			if (name !== '') excluded.add(name);
		}
	}
	const out: Array<[string, string]> = [];
	for (let index = 0; index + 1 < raw.length; index += 2) {
		const name = (raw[index] ?? '').toLowerCase();
		const value = raw[index + 1] ?? '';
		if (excluded.has(name) || !HTTP_TOKEN.test(name) || /[\r\n\0]/.test(value)) continue;
		out.push([name, value]);
	}
	return out;
}

function headersForHop(url: URL, headers: Array<[string, string]>, body: Uint8Array): Array<[string, string]> {
	const out = headers.filter(([name]) => !HOP_REQUEST.has(name.toLowerCase()));
	out.push(['Host', url.host]);
	if (body.length > 0) out.push(['Content-Length', String(body.length)]);
	return out;
}

function locationOf(headers: Array<[string, string]>): string | null {
	for (const [name, value] of headers) if (name.toLowerCase() === 'location') return value;
	return null;
}

function isRedirect(status: number): boolean {
	return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

function networkError(): Error {
	return coded('ECONNRESET', 'the upstream request failed');
}

/** One hop. Resolves only on a complete, bounded response; every socket event maps to exactly one settle. */
function perform(deps: FetchDeps, url: URL, method: string, headers: Array<[string, string]>, body: Uint8Array, judged: Judged, timeoutMs: number, signal?: AbortSignal): Promise<RawResponse> {
	let detachAbort: (() => void) | null = null;
	const pending = new Promise<RawResponse>((resolve, reject) => {
		let settled = false;
		let req: ClientRequest | null = null;
		let res: IncomingMessage | null = null;
		let timer: ReturnType<typeof setTimeout> | null = null;
		const cancel = (): void => {
			if (settled) return;
			settled = true;
			if (timer !== null) clearTimeout(timer);
			res?.destroy();
			req?.destroy();
			reject(coded('ECONNRESET', 'the fetch was cancelled'));
		};
		const succeed = (value: RawResponse): void => {
			if (settled) return;
			settled = true;
			if (timer !== null) clearTimeout(timer);
			resolve(value);
		};
		const fail = (error: unknown): void => {
			if (settled) return;
			settled = true;
			if (timer !== null) clearTimeout(timer);
			req?.destroy();
			reject(error instanceof Error ? error : coded('ECONNRESET', 'the upstream request failed'));
		};
		const onResponse = (incoming: IncomingMessage): void => {
			res = incoming;
			const chunks: Buffer[] = [];
			let total = 0;
			incoming.on('data', (chunk: Buffer) => {
				total += chunk.length;
				if (total > MAX_RESPONSE_BYTES) {
					/* Settle as ENOBUFS before destroying the response: a synchronous 'aborted'
					   event would otherwise overwrite the precise refusal with ECONNRESET. */
					fail(coded('ENOBUFS', 'the response is too large'));
					incoming.destroy();
					return;
				}
				chunks.push(chunk);
			});
			incoming.on('end', () => {
				const pairs = responseHeaders(incoming.rawHeaders);
				succeed({
					status: incoming.statusCode ?? 502,
					statusText: incoming.statusMessage ?? '',
					headers: pairs,
					location: locationOf(pairs),
					body: new Uint8Array(Buffer.concat(chunks)),
				});
			});
			incoming.on('error', () => fail(networkError()));
			incoming.on('aborted', () => fail(coded('ECONNRESET', 'the upstream response was aborted')));
		};
		const secure = url.protocol === 'https:';
		const options: RequestOptions = {
			host: judged.address,
			port: judged.port,
			method,
			path: `${url.pathname}${url.search}`,
			headers: toOutgoing(headers),
			agent: false,
			setHost: false,
			family: judged.family,
			servername: secure ? judged.hostname : undefined,
		};
		timer = setTimeout(() => fail(coded('ETIMEDOUT', 'the fetch timed out')), timeoutMs);
		timer.unref();
		signal?.addEventListener('abort', cancel, { once: true });
		detachAbort = () => signal?.removeEventListener('abort', cancel);
		try {
			deps.log({ event: 'fetch-connect', host: judged.hostname, port: judged.port, address: judged.address, family: judged.family });
			req = secure ? https.request(options, onResponse) : http.request(options, onResponse);
		} catch {
			fail(networkError());
			return;
		}
		req.on('error', () => fail(networkError()));
		req.setTimeout(timeoutMs, () => fail(coded('ETIMEDOUT', 'the fetch timed out')));
		try {
			req.end(body.length > 0 ? Buffer.from(body) : undefined);
		} catch {
			fail(networkError());
		}
	});
	return pending.finally(() => {
		detachAbort?.();
	});
}

export async function executeFetch(deps: FetchDeps, request: P.FetchRequest, body: Uint8Array, signal?: AbortSignal): Promise<{ head: P.FetchHead; body: Uint8Array }> {
	const prepared = prepare(deps, request, body);
	/* One deadline governs the whole request, including the DNS judgement BEFORE any socket
	   is opened. The controller is passed into resolveForConnect so a timed-out or cancelled
	   lookup releases its Gate slot instead of pinning it until the resolver answers. */
	const controller = new AbortController();
	const forwardAbort = (): void => controller.abort();
	if (signal !== undefined) {
		if (signal.aborted) controller.abort();
		else signal.addEventListener('abort', forwardAbort, { once: true });
	}
	let timedOut = false;
	const deadline = setTimeout(() => { timedOut = true; controller.abort(); }, prepared.timeoutMs);
	deadline.unref();
	let url = prepared.url;
	let method = prepared.method;
	let headers = prepared.headers;
	let payload = prepared.body;
	let redirected = false;
	try {
	for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
		if (controller.signal.aborted) {
			if (timedOut) throw coded('ETIMEDOUT', 'the fetch timed out');
			throw coded('ECONNRESET', 'the fetch was cancelled');
		}
		let judged: Judged;
		try {
			judged = await judge(deps, url, controller.signal);
		} catch (error) {
			if (timedOut) throw coded('ETIMEDOUT', 'the fetch timed out');
			throw error;
		}
		if (controller.signal.aborted) {
			if (timedOut) throw coded('ETIMEDOUT', 'the fetch timed out');
			throw coded('ECONNRESET', 'the fetch was cancelled');
		}
		const raw = await perform(deps, url, method, headersForHop(url, headers, payload), payload, judged, prepared.timeoutMs, signal);
		deps.log({ event: 'fetch-response', host: judged.hostname, port: judged.port, status: raw.status, bytes: raw.body.length });
		if (prepared.redirect === 'follow' && isRedirect(raw.status) && raw.location !== null) {
			if (hop >= MAX_REDIRECTS) throw coded('EINVAL', 'too many redirects');
			assertRawHost(raw.location);
			let next: URL;
			try { next = new URL(raw.location, url); } catch { throw coded('EINVAL', 'invalid redirect location'); }
			if (next.protocol !== 'http:' && next.protocol !== 'https:') throw coded('EPOLICY', 'a redirect may only use http or https');
			if (next.origin !== url.origin) headers = headers.filter(([name]) => !CREDENTIAL_HEADERS.has(name.toLowerCase()));
			if (raw.status === 303 || ((raw.status === 301 || raw.status === 302) && method !== 'GET' && method !== 'HEAD')) {
				method = 'GET';
				payload = new Uint8Array(0);
			}
			url = next;
			redirected = true;
			continue;
		}
		const head: P.FetchHead = { status: raw.status, statusText: raw.statusText, headers: raw.headers, url: url.href, redirected };
		return { head, body: raw.body };
	}
	} finally {
		clearTimeout(deadline);
		if (signal !== undefined) signal.removeEventListener('abort', forwardAbort);
	}
	throw coded('EINVAL', 'too many redirects');
}
