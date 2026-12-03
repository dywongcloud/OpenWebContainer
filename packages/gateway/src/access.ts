/**
 * Who may talk to the gateway: the Host header (DNS rebinding), the Origin header (cross-site WebSocket hijacking) and the bearer token.
 *
 * A browser attaches `Origin` to every WebSocket handshake and a page cannot change it, so a handshake whose Origin is not ours is
 * refused before anything else happens. A page on another site can still make the browser open a connection to a gateway on
 * localhost, and a hostile DNS name can be re-pointed at 127.0.0.1 so that the page is "same origin" with the gateway: the `Host`
 * header, which the page cannot choose, names the hostname the browser asked for, and a name we do not serve is refused. The token
 * decides whether a client that sends no Origin (a command-line tool) may connect at all, and it is only ever handed to a page that
 * passed both checks.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';

export interface AccessOptions {
	/** Host names (no port) the gateway answers to; `*.localhost` style suffix patterns are allowed. Default: loopback names. */
	allowedHosts?: string[];
	/** Origins (`scheme://host[:port]`) allowed in addition to the page's own origin (the Host header, same scheme-agnostic origin). */
	allowedOrigins?: string[];
	/**
	 * Accept peers that are not on this machine. By default only a connection from the loopback is served: the Host header is chosen by
	 * the client, so on a server that listens beyond loopback (`vite --host`) any machine on the network could send `Host: localhost`
	 * and be given the token. A reverse proxy on the same machine connects from the loopback and passes; whoever is behind it must be
	 * authenticated by it.
	 */
	allowRemote?: boolean;
}

/** The peer address of a connection that is on this machine (127.0.0.0/8, ::1, and the IPv4-mapped forms of them). */
export function isLoopbackPeer(address: string | undefined): boolean {
	if (address === undefined) return false;
	const bare = address.replace(/^::ffff:/i, '');
	return bare === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(bare);
}

/**
 * Loopback names only. `*.localhost` is deliberately NOT here: a server in the container that is given a name under it (a preview at
 * `3000-abc.localhost`) would be "the page's own origin" to the gateway, and the code in the container must never be.
 */
export const DEFAULT_ALLOWED_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

/** 32 random bytes as base64url: 43 characters of [A-Za-z0-9_-], which is also a valid WebSocket subprotocol token. */
export function newToken(): string {
	return randomBytes(32).toString('base64url');
}

/** Compares two secrets in constant time and without leaking their lengths. */
export function tokenMatches(given: string | undefined, expected: string): boolean {
	if (typeof given !== 'string' || given.length === 0) return false;
	const a = createHash('sha256').update(given).digest();
	const b = createHash('sha256').update(expected).digest();
	return timingSafeEqual(a, b);
}

export interface ParsedHost {
	hostname: string;
	port: number | null;
}

/** `host`, `host:port`, `[v6]` or `[v6]:port`; anything with userinfo, a path, spaces or control characters is not a Host value. */
export function parseHostHeader(value: string | undefined): ParsedHost | null {
	if (typeof value !== 'string' || value.length === 0 || value.length > 255) return null;
	if (/[\s/\\@?#\u0000-\u001f\u007f]/.test(value)) return null;
	let hostname: string;
	let portText = '';
	if (value.startsWith('[')) {
		const close = value.indexOf(']');
		if (close < 0) return null;
		hostname = value.slice(0, close + 1).toLowerCase();
		const rest = value.slice(close + 1);
		if (rest !== '') {
			if (!rest.startsWith(':')) return null;
			portText = rest.slice(1);
		}
	} else {
		const colon = value.lastIndexOf(':');
		if (colon >= 0) {
			hostname = value.slice(0, colon).toLowerCase();
			portText = value.slice(colon + 1);
		} else {
			hostname = value.toLowerCase();
		}
		if (hostname.includes(':')) return null;
	}
	hostname = hostname.replace(/\.$/, '');
	if (hostname === '') return null;
	let port: number | null = null;
	if (portText !== '') {
		if (!/^\d{1,5}$/.test(portText)) return null;
		port = Number(portText);
		if (port > 65535) return null;
	}
	return { hostname, port };
}

export function hostAllowed(hostHeader: string | undefined, allowedHosts: string[] = DEFAULT_ALLOWED_HOSTS): boolean {
	const parsed = parseHostHeader(hostHeader);
	if (parsed === null) return false;
	for (const entry of allowedHosts) {
		const pattern = entry.toLowerCase().replace(/\.$/, '');
		if (pattern.startsWith('*.')) {
			if (parsed.hostname.endsWith(pattern.slice(1)) && parsed.hostname.length > pattern.length - 1) return true;
		} else if (parsed.hostname === pattern) {
			return true;
		}
	}
	return false;
}

/** `scheme://host[:port]` reduced to the parts an origin comparison uses; the string 'null' and anything unparsable are refused. */
export function parseOrigin(value: string | undefined): { scheme: string; host: ParsedHost } | null {
	if (typeof value !== 'string') return null;
	const match = /^(https?|wss?):\/\/([^/?#\s]+)$/i.exec(value);
	if (match === null) return null;
	const host = parseHostHeader(match[2]);
	return host === null ? null : { scheme: match[1].toLowerCase(), host };
}

function sameHostAndPort(a: ParsedHost, b: ParsedHost): boolean {
	return a.hostname === b.hostname && a.port === b.port;
}

/**
 * Whether an Origin may use this gateway. The page's own origin (same host name and port as the Host header of this request) is
 * allowed; so is any origin listed in `allowedOrigins`. `null`, a missing scheme and every other origin are not.
 */
export function originAllowed(origin: string, hostHeader: string | undefined, options: AccessOptions = {}): boolean {
	const parsed = parseOrigin(origin);
	if (parsed === null) return false;
	const self = parseHostHeader(hostHeader);
	if (self !== null && sameHostAndPort(parsed.host, self)) return true;
	for (const entry of options.allowedOrigins ?? []) {
		const allowed = parseOrigin(entry);
		if (allowed !== null && allowed.scheme === parsed.scheme && sameHostAndPort(allowed.host, parsed.host)) return true;
	}
	return false;
}

export type Access = { ok: true; browser: boolean } | { ok: false; status: number; reason: string };

/**
 * The check for any request to the gateway (the info endpoint and the WebSocket handshake): the Host must be one we serve, and an
 * Origin, when the client sent one, must be ours. `browser` says whether an Origin came with it (a client without one is not a page
 * and has to prove itself with the token).
 */
export function checkRequest(headers: IncomingHttpHeaders, options: AccessOptions = {}, peer?: string): Access {
	if (peer !== undefined && options.allowRemote !== true && !isLoopbackPeer(peer)) return { ok: false, status: 403, reason: 'remote peers are not served' };
	const host = headers.host;
	if (!hostAllowed(host, options.allowedHosts ?? DEFAULT_ALLOWED_HOSTS)) return { ok: false, status: 421, reason: 'host not served by this gateway' };
	const origin = headers.origin;
	if (origin === undefined) {
		const site = headers['sec-fetch-site'];
		if (typeof site === 'string' && site !== 'same-origin' && site !== 'none') return { ok: false, status: 403, reason: 'cross-site request without an origin' };
		return { ok: true, browser: false };
	}
	if (typeof origin !== 'string' || !originAllowed(origin, host, options)) return { ok: false, status: 403, reason: 'origin not allowed' };
	const site = headers['sec-fetch-site'];
	if (typeof site === 'string' && site !== 'same-origin' && site !== 'same-site' && site !== 'none') return { ok: false, status: 403, reason: 'cross-site request' };
	return { ok: true, browser: true };
}
