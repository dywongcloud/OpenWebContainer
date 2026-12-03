/**
 * owc-gw.v1: the wire protocol between a container (the client, in a browser worker) and a gateway (the server, a Node process).
 *
 * One WebSocket carries many streams. Every message is one binary frame:
 *
 *     u8 type | u32 stream (little endian) | payload
 *
 * Stream 0 is the session itself (WELCOME, PING, PONG, session errors). The client opens streams with even ids (2, 4, 6, ...), the
 * server with odd ids (1, 3, 5, ...), so neither side ever has to ask the other for an id. A stream is one TCP connection, one DNS
 * query, one HTTP exchange, or one inbound connection to something the container exposed.
 *
 * Flow control is per stream and per direction, counted in payload bytes: a receiver grants a window (WELCOME announces the initial
 * one for both directions) and sends CREDIT frames as it consumes data; a sender never has more than the granted bytes in flight. A
 * slow reader therefore stalls only its own stream (no head-of-line blocking of the others), and memory on both sides is bounded by
 * window x streams, not by what a fast writer pushes.
 *
 * This file is isomorphic (no Node APIs) and is the single source of truth: packages/core copies it (scripts/build-uplink-protocol.mjs)
 * and a check fails when the copies differ.
 */

export const SUBPROTOCOL = 'owc-gw.v1';
/** A bearer token travels as a second subprotocol, `owc-token.<token>`, so it never appears in a URL or a log line. */
export const TOKEN_SUBPROTOCOL_PREFIX = 'owc-token.';

export const Type = {
	// session
	Welcome: 0x81,
	Ping: 0x7e,
	Pong: 0x7f,
	// tcp
	Connect: 0x02,
	Connected: 0x82,
	Data: 0x03,
	Credit: 0x04,
	End: 0x05,
	Close: 0x06,
	Fail: 0x83,
	// dns
	Resolve: 0x10,
	Resolved: 0x90,
	// http
	Fetch: 0x20,
	FetchHead: 0xa0,
	// inbound
	Expose: 0x30,
	Exposed: 0xb0,
	Unexpose: 0x31,
	Inbound: 0xb1,
	Accept: 0x32,
} as const;

/** Reasons carried by CLOSE and FAIL. The client turns each into the errno code a Node program expects. */
export const Reason = {
	Ok: 0,
	Unknown: 1,
	Voluntary: 2,
	NetworkError: 3,
	Refused: 4,
	Unreachable: 5,
	Timeout: 6,
	NotFound: 7,
	Policy: 8,
	Limit: 9,
	Reset: 10,
	Protocol: 11,
	Unsupported: 12,
	AddressInUse: 13,
	BadRequest: 14,
} as const;

export const ERRNO_CODE: Record<number, string> = {
	[Reason.Unknown]: 'ECONNRESET',
	[Reason.NetworkError]: 'ECONNRESET',
	[Reason.Refused]: 'ECONNREFUSED',
	[Reason.Unreachable]: 'EHOSTUNREACH',
	[Reason.Timeout]: 'ETIMEDOUT',
	[Reason.NotFound]: 'ENOTFOUND',
	[Reason.Policy]: 'EACCES',
	[Reason.Limit]: 'ENOBUFS',
	[Reason.Reset]: 'ECONNRESET',
	[Reason.Protocol]: 'EPROTO',
	[Reason.Unsupported]: 'ENOTSUP',
	[Reason.AddressInUse]: 'EADDRINUSE',
	[Reason.BadRequest]: 'EINVAL',
};

export interface Frame {
	type: number;
	stream: number;
	payload: Uint8Array;
}

/** Limits the server announces in WELCOME. The client must respect them; the server enforces them regardless. */
export interface Welcome {
	version: 1;
	session: string;
	/** Bytes a sender may have in flight on one stream before it waits for CREDIT (both directions). */
	window: number;
	/** Largest DATA payload in one frame. */
	maxFrame: number;
	maxStreams: number;
	features: string[];
	/** What the policy lets through, for display and for error messages; never used for enforcement on the client. */
	policy: { allowClasses: string[]; aliases: string[] };
	/** How the gateway names exposed servers, or null when it cannot (no public host name is configured). */
	publicBase: { scheme: string; domain: string; port: number | null } | null;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function encodeFrame(type: number, stream: number, payload?: Uint8Array | string | object): Uint8Array {
	const body = payload === undefined ? new Uint8Array(0) : payload instanceof Uint8Array ? payload : encoder.encode(typeof payload === 'string' ? payload : JSON.stringify(payload));
	const out = new Uint8Array(5 + body.length);
	out[0] = type;
	new DataView(out.buffer).setUint32(1, stream >>> 0, true);
	out.set(body, 5);
	return out;
}

export function decodeFrame(bytes: Uint8Array): Frame | null {
	if (bytes.length < 5) return null;
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	return { type: bytes[0], stream: view.getUint32(1, true), payload: bytes.subarray(5) };
}

export function json<T = unknown>(payload: Uint8Array): T {
	return JSON.parse(decoder.decode(payload)) as T;
}

export function text(payload: Uint8Array): string {
	return decoder.decode(payload);
}

/** CONNECT payload: u16 port (LE) | u8 flags | utf8 host. Flags: bit 0 = IPv4 only, bit 1 = IPv6 only. */
export function encodeConnect(host: string, port: number, family: 0 | 4 | 6 = 0): Uint8Array {
	const name = encoder.encode(host);
	const out = new Uint8Array(3 + name.length);
	new DataView(out.buffer).setUint16(0, port, true);
	out[2] = family === 4 ? 1 : family === 6 ? 2 : 0;
	out.set(name, 3);
	return out;
}

export function decodeConnect(payload: Uint8Array): { host: string; port: number; family: 0 | 4 | 6 } | null {
	if (payload.length < 4) return null;
	const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
	const flags = payload[2];
	return { port: view.getUint16(0, true), family: flags & 1 ? 4 : flags & 2 ? 6 : 0, host: decoder.decode(payload.subarray(3)) };
}

/** CONNECTED payload: JSON {family, remoteAddress, remotePort, localAddress, localPort}. */
export interface Connected {
	family: 4 | 6;
	remoteAddress: string;
	remotePort: number;
	localAddress: string;
	localPort: number;
}

/** CREDIT payload: u32 (LE) bytes the sender of this frame is ready to receive in addition. */
export function encodeCredit(bytes: number): Uint8Array {
	const out = new Uint8Array(4);
	new DataView(out.buffer).setUint32(0, bytes >>> 0, true);
	return out;
}

export function decodeCredit(payload: Uint8Array): number {
	return payload.length < 4 ? 0 : new DataView(payload.buffer, payload.byteOffset, payload.byteLength).getUint32(0, true);
}

/** CLOSE and FAIL payload: u8 reason | utf8 detail. */
export function encodeReason(reason: number, detail = ''): Uint8Array {
	const text = encoder.encode(detail.slice(0, 240));
	const out = new Uint8Array(1 + text.length);
	out[0] = reason;
	out.set(text, 1);
	return out;
}

export function decodeReason(payload: Uint8Array): { reason: number; detail: string } {
	return { reason: payload.length > 0 ? payload[0] : Reason.Unknown, detail: payload.length > 1 ? decoder.decode(payload.subarray(1)) : '' };
}

/** RESOLVE payload: u16 record type (LE) | utf8 name. Record types: 0 = addresses (A and AAAA, like dns.lookup with all), else the DNS type number. */
export function encodeResolve(rrtype: number, name: string): Uint8Array {
	const text = encoder.encode(name);
	const out = new Uint8Array(2 + text.length);
	new DataView(out.buffer).setUint16(0, rrtype, true);
	out.set(text, 2);
	return out;
}

export function decodeResolve(payload: Uint8Array): { rrtype: number; name: string } | null {
	if (payload.length < 3) return null;
	return { rrtype: new DataView(payload.buffer, payload.byteOffset, payload.byteLength).getUint16(0, true), name: decoder.decode(payload.subarray(2)) };
}

/** FETCH payload (JSON). The request body, when `body` is true, follows as DATA frames on the same stream, then END. */
export interface FetchRequest {
	method: string;
	url: string;
	headers: Array<[string, string]>;
	body: boolean;
	redirect: 'manual' | 'follow';
	timeoutMs?: number;
}

export interface FetchHead {
	status: number;
	statusText: string;
	headers: Array<[string, string]>;
	url: string;
	redirected: boolean;
}

export interface ExposeRequest {
	/** `tcp`: the gateway binds a TCP port and relays each connection. `http`: the gateway routes requests by Host name. */
	kind: 'tcp' | 'http';
	/** The container's own port the traffic goes to. */
	targetPort: number;
	/** tcp: the address to bind (default loopback) and the port (0 = any free one). */
	bind?: string;
	port?: number;
	/** http: the label in front of the gateway's public domain (default `<targetPort>-<session>`). */
	label?: string;
}

export interface Exposed {
	id: number;
	kind: 'tcp' | 'http';
	targetPort: number;
	/** The address to reach it at: for tcp the bind address and port; for http the public host name. */
	host: string;
	port: number | null;
	url: string | null;
}

export interface InboundOpen {
	exposure: number;
	kind: 'tcp' | 'http';
	targetPort: number;
	peer: { address: string; port: number };
}
