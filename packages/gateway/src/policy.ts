/**
 * Destination policy of the gateway: what an address is, and which (name, port) the gateway may connect to.
 *
 * The decision is made on the ADDRESSES a name resolved to, never on the text the caller sent: `2130706433`, `0x7f.1`, `127.1`,
 * `::ffff:7f00:1`, `64:ff9b::7f00:1` and a public name whose DNS record points at 169.254.169.254 are all the same thing to a
 * connect(), and only the resolved address says so. The caller of `evaluate` resolves once, passes every address, and then connects to
 * the ADDRESS this module returns (not to the name again), which is what closes the resolve-then-connect gap a rebinding name opens.
 *
 * Default stance: only public addresses. Loopback, private (RFC 1918, unique-local), CGNAT, link-local, multicast, unspecified and the
 * reserved ranges are refused, and cloud metadata addresses are refused whatever the rules say. An operator opens a private destination
 * with an explicit allow rule (`127.0.0.1:5432`, `10.0.0.0/8:*`, `db.internal:5432`, `*.corp.example:3306`), never with a switch that
 * opens a whole class by accident.
 */
import { isIP } from 'node:net';
import { networkInterfaces } from 'node:os';

export type AddressClass = 'public' | 'loopback' | 'private' | 'cgnat' | 'link-local' | 'multicast' | 'unspecified' | 'reserved' | 'metadata';

/**
 * The classes an explicit allow rule may open by default. Metadata, multicast, unspecified and reserved addresses are never
 * reachable, and neither is link-local (169.254.0.0/16 holds the cloud metadata services, fe80::/10 other machines' interfaces):
 * no database lives there that a rule would be worth the risk for. A shared deployment passes `overridable: []`, which makes every
 * private destination unreachable whatever rules say.
 */
const DEFAULT_OVERRIDABLE: AddressClass[] = ['loopback', 'private', 'cgnat'];

/** Strict dotted quad: four decimal parts, each 0 to 255, no leading zeros (`010` is octal to some parsers, so it is refused). */
export function parseIPv4(text: string): number | null {
	const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
	if (match === null) return null;
	let value = 0;
	for (let index = 1; index <= 4; index++) {
		const part = match[index];
		if (part.length > 1 && part.startsWith('0')) return null;
		const number = Number(part);
		if (number > 255) return null;
		value = value * 256 + number;
	}
	return value;
}

/** An IPv6 literal (zone id ignored, embedded dotted tail allowed) as 16 bytes, or null. */
export function parseIPv6(input: string): Uint8Array | null {
	let text = input;
	const zone = text.indexOf('%');
	if (zone >= 0) text = text.slice(0, zone);
	if (isIP(text) !== 6) return null;
	let tail: number[] | null = null;
	const lastColon = text.lastIndexOf(':');
	const lastPart = text.slice(lastColon + 1);
	if (lastPart.includes('.')) {
		const v4 = parseIPv4(lastPart);
		if (v4 === null) return null;
		tail = [(v4 >>> 24) & 255, (v4 >>> 16) & 255, (v4 >>> 8) & 255, v4 & 255];
		text = text.slice(0, lastColon + 1) + '0:0';
	}
	const halves = text.split('::');
	if (halves.length > 2) return null;
	const head = halves[0] === '' ? [] : halves[0].split(':');
	const rest = halves.length === 2 && halves[1] !== '' ? halves[1].split(':') : [];
	const fill = 8 - head.length - rest.length;
	if (halves.length === 1 ? head.length !== 8 : fill < 1) return null;
	const groups = [...head, ...new Array<string>(Math.max(0, fill)).fill('0'), ...rest];
	if (groups.length !== 8) return null;
	const out = new Uint8Array(16);
	for (let index = 0; index < 8; index++) {
		if (!/^[0-9a-fA-F]{1,4}$/.test(groups[index])) return null;
		const value = parseInt(groups[index], 16);
		out[index * 2] = value >> 8;
		out[index * 2 + 1] = value & 255;
	}
	if (tail !== null) out.set(tail, 12);
	return out;
}

const V4_METADATA = new Set(['169.254.169.254', '169.254.170.2', '169.254.170.23', '100.100.100.200', '168.63.129.16', '192.0.0.192']);
const V4_TABLE: Array<[number, number, AddressClass]> = ([
	['0.0.0.0', 8, 'unspecified'],
	['10.0.0.0', 8, 'private'],
	['100.64.0.0', 10, 'cgnat'],
	['127.0.0.0', 8, 'loopback'],
	['169.254.0.0', 16, 'link-local'],
	['172.16.0.0', 12, 'private'],
	['192.0.0.0', 24, 'reserved'],
	['192.0.2.0', 24, 'reserved'],
	['192.88.99.0', 24, 'reserved'],
	['192.168.0.0', 16, 'private'],
	['198.18.0.0', 15, 'reserved'],
	['198.51.100.0', 24, 'reserved'],
	['203.0.113.0', 24, 'reserved'],
	['224.0.0.0', 4, 'multicast'],
	['240.0.0.0', 4, 'reserved'],
] as Array<[string, number, AddressClass]>).map(([base, length, cls]) => [parseIPv4(base) as number, length, cls]);

function v4Text(value: number): string {
	return `${(value >>> 24) & 255}.${(value >>> 16) & 255}.${(value >>> 8) & 255}.${value & 255}`;
}

export function classifyIPv4(value: number): AddressClass {
	if (V4_METADATA.has(v4Text(value))) return 'metadata';
	for (const [base, length, cls] of V4_TABLE) {
		const shift = 32 - length;
		if (Math.floor(value / 2 ** shift) === Math.floor(base / 2 ** shift)) return cls;
	}
	return 'public';
}

function zeroRun(bytes: Uint8Array, from: number, to: number): boolean {
	for (let index = from; index < to; index++) if (bytes[index] !== 0) return false;
	return true;
}

function v4At(bytes: Uint8Array, offset: number): number {
	return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
}

export function classifyIPv6(bytes: Uint8Array): AddressClass {
	if (zeroRun(bytes, 0, 15)) {
		if (bytes[15] === 0) return 'unspecified';
		if (bytes[15] === 1) return 'loopback';
	}
	// ::ffff:a.b.c.d (IPv4-mapped): the address is that IPv4 address
	if (zeroRun(bytes, 0, 10) && bytes[10] === 0xff && bytes[11] === 0xff) return classifyIPv4(v4At(bytes, 12));
	// ::a.b.c.d (IPv4-compatible, deprecated): some stacks still route it to the embedded address
	if (zeroRun(bytes, 0, 12)) {
		const embedded = classifyIPv4(v4At(bytes, 12));
		return embedded === 'public' ? 'reserved' : embedded;
	}
	// 64:ff9b::/96 (NAT64): the gateway's own network may translate it to the embedded IPv4 address
	if (bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b) {
		if (zeroRun(bytes, 4, 12)) return classifyIPv4(v4At(bytes, 12));
		if (bytes[4] === 0x00 && bytes[5] === 0x01) return 'private'; // 64:ff9b:1::/48, local-use NAT64
	}
	// 2002::/16 (6to4): traffic goes to a relay for the embedded IPv4 address; a public embedded address is still "reserved" (deprecated)
	if (bytes[0] === 0x20 && bytes[1] === 0x02) {
		const embedded = classifyIPv4(v4At(bytes, 2));
		return embedded === 'public' ? 'reserved' : embedded;
	}
	// 2001::/23 (IETF protocol assignments: Teredo, benchmarking, ORCHID), 2001:db8::/32 (documentation), 3fff::/20 (documentation), 5f00::/16 (SRv6)
	if (bytes[0] === 0x20 && bytes[1] === 0x01 && (bytes[2] & 0xfe) === 0x00) return 'reserved';
	if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8) return 'reserved';
	if (bytes[0] === 0x3f && bytes[1] === 0xff && (bytes[2] & 0xf0) === 0x00) return 'reserved';
	if (bytes[0] === 0x5f && bytes[1] === 0x00) return 'reserved';
	// instance metadata over IPv6: AWS fd00:ec2::254, GCE fd20:ce::254
	if (isMetadataV6(bytes)) return 'metadata';
	if ((bytes[0] & 0xfe) === 0xfc) return 'private'; // fc00::/7 unique local
	if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) return 'link-local'; // fe80::/10
	if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0xc0) return 'private'; // fec0::/10 site-local, deprecated
	if (bytes[0] === 0xff) return 'multicast';
	if ((bytes[0] & 0xe0) === 0x20) return 'public'; // 2000::/3 global unicast
	return 'reserved';
}

function isMetadataV6(bytes: Uint8Array): boolean {
	const aws = bytes[0] === 0xfd && bytes[1] === 0x00 && bytes[2] === 0x0e && bytes[3] === 0xc2;
	const gce = bytes[0] === 0xfd && bytes[1] === 0x20 && bytes[2] === 0x00 && bytes[3] === 0xce;
	return (aws || gce) && zeroRun(bytes, 4, 14) && bytes[14] === 0x02 && bytes[15] === 0x54;
}

/** The class of an IP literal, or null when the text is not an IP literal. */
export function classifyAddress(address: string): AddressClass | null {
	const family = isIP(address.includes('%') ? address.slice(0, address.indexOf('%')) : address);
	if (family === 4) {
		const value = parseIPv4(address);
		return value === null ? null : classifyIPv4(value);
	}
	if (family === 6) {
		const bytes = parseIPv6(address);
		return bytes === null ? null : classifyIPv6(bytes);
	}
	return null;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// rules

type HostPattern =
	| { kind: 'any' }
	| { kind: 'name'; name: string }
	| { kind: 'suffix'; suffix: string }
	| { kind: 'cidr4'; base: number; length: number }
	| { kind: 'cidr6'; base: Uint8Array; length: number };

export interface Rule {
	readonly source: string;
	readonly host: HostPattern;
	readonly ports: Array<[number, number]> | null; // null = any port
	/** `name:port@10.0.0.0/8`: the name only counts when it resolves into one of these ranges. A rule with none follows DNS wherever it goes. */
	readonly via: HostPattern[] | null;
}

function parsePorts(text: string): Array<[number, number]> | null {
	if (text === '*' || text === '') return null;
	const ranges: Array<[number, number]> = [];
	for (const part of text.split(/[,+]/)) {
		const match = /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(part.trim());
		if (match === null) throw new Error(`invalid port list "${text}"`);
		const low = Number(match[1]);
		const high = match[2] === undefined ? low : Number(match[2]);
		if (low > 65535 || high > 65535 || high < low) throw new Error(`invalid port range "${part}"`);
		ranges.push([low, high]);
	}
	return ranges;
}

function cidr6Contains(base: Uint8Array, length: number, bytes: Uint8Array): boolean {
	const whole = length >> 3;
	for (let index = 0; index < whole; index++) if (base[index] !== bytes[index]) return false;
	const rest = length & 7;
	if (rest === 0) return true;
	const mask = (0xff << (8 - rest)) & 0xff;
	return (base[whole] & mask) === (bytes[whole] & mask);
}

/**
 * One rule. Forms: `host:port`, `*.suffix:port`, `1.2.3.4:port`, `10.0.0.0/8:port`, `[::1]:port`, `[fd00::/8]:port`, `*:port`.
 * The port part is `*` (or left out), a number, a range `5400-5500`, or a comma list.
 */
export function parseRule(text: string): Rule {
	let source = text.trim();
	if (source === '') throw new Error('empty rule');
	let via: HostPattern[] | null = null;
	const at = source.indexOf('@');
	if (at >= 0) {
		via = source.slice(at + 1).split('|').map((part) => {
			const range = parseRule(part + ':*');
			if (range.host.kind === 'name' || range.host.kind === 'suffix' || range.host.kind === 'any') throw new Error(`the "@" part of "${source}" must be an address or a CIDR range`);
			return range.host;
		});
		source = source.slice(0, at);
	}
	let hostText: string;
	let portText = '*';
	if (source.startsWith('[')) {
		const close = source.indexOf(']');
		if (close < 0) throw new Error(`unclosed [ in rule "${source}"`);
		hostText = source.slice(1, close);
		const after = source.slice(close + 1);
		if (after !== '') {
			if (!after.startsWith(':')) throw new Error(`invalid rule "${source}"`);
			portText = after.slice(1);
		}
	} else if (isIP(source) === 6) {
		hostText = source;
	} else {
		const colon = source.lastIndexOf(':');
		if (colon >= 0) {
			hostText = source.slice(0, colon);
			portText = source.slice(colon + 1);
		} else {
			hostText = source;
		}
	}
	const ports = parsePorts(portText);
	let host: HostPattern;
	const slash = hostText.indexOf('/');
	if (hostText === '*') {
		host = { kind: 'any' };
	} else if (slash >= 0) {
		const address = hostText.slice(0, slash);
		const prefix = hostText.slice(slash + 1);
		/* "10.0.0.0/" must not read as /0, which is every address */
		if (!/^\d{1,3}$/.test(prefix)) throw new Error(`invalid prefix length in "${source}"`);
		const length = Number(prefix);
		if (isIP(address) === 4) {
			const base = parseIPv4(address);
			if (base === null || length > 32) throw new Error(`invalid IPv4 CIDR "${source}"`);
			host = { kind: 'cidr4', base, length };
		} else if (isIP(address) === 6) {
			const base = parseIPv6(address);
			if (base === null || length > 128) throw new Error(`invalid IPv6 CIDR "${source}"`);
			host = { kind: 'cidr6', base, length };
		} else {
			throw new Error(`invalid CIDR "${source}"`);
		}
	} else if (isIP(hostText) === 4) {
		const base = parseIPv4(hostText);
		if (base === null) throw new Error(`invalid IPv4 address in "${source}"`);
		host = { kind: 'cidr4', base, length: 32 };
	} else if (isIP(hostText) === 6) {
		const base = parseIPv6(hostText);
		if (base === null) throw new Error(`invalid IPv6 address in "${source}"`);
		host = { kind: 'cidr6', base, length: 128 };
	} else if (hostText.startsWith('*.')) {
		host = { kind: 'suffix', suffix: hostText.slice(1).toLowerCase() };
	} else if (/^(?:0x[0-9a-f]+|\d+)(?:\.(?:0x[0-9a-f]+|\d+))*$/i.test(hostText)) {
		/* "10.0.0.5:22,2222" in an environment variable is cut at the comma: the second rule is the bare number 2222, which is not a host */
		throw new Error(`"${hostText}" in rule "${source}" is a number, not a host name or an address (separate the ports of one rule with "+": host:22+2222)`);
	} else if (/^[A-Za-z0-9._-]+$/.test(hostText)) {
		host = { kind: 'name', name: hostText.toLowerCase().replace(/\.$/, '') };
	} else {
		throw new Error(`invalid host "${hostText}" in rule "${source}"`);
	}
	return { source, host, ports, via };
}

function portMatches(rule: Rule, port: number | null): boolean {
	return port === null || rule.ports === null || rule.ports.some(([low, high]) => port >= low && port <= high);
}

/** Whether `rule` covers this request: the name the caller asked for, the address it resolved to, and the port (null: any port). */
export function ruleMatches(rule: Rule, name: string, address: string, port: number | null): boolean {
	if (!portMatches(rule, port)) return false;
	if (rule.via !== null && !rule.via.some((range) => hostMatches(range, name, address))) return false;
	return hostMatches(rule.host, name, address);
}

function hostMatches(host: HostPattern, name: string, address: string): boolean {
	switch (host.kind) {
		case 'any':
			return true;
		case 'name':
			return name.toLowerCase().replace(/\.$/, '') === host.name;
		case 'suffix': {
			const lower = name.toLowerCase().replace(/\.$/, '');
			return lower.endsWith(host.suffix) && lower.length > host.suffix.length;
		}
		case 'cidr4': {
			const value = parseIPv4(address);
			if (value === null) {
				const mapped = parseIPv6(address);
				if (mapped === null || !(zeroRun(mapped, 0, 10) && mapped[10] === 0xff && mapped[11] === 0xff)) return false;
				return Math.floor(v4At(mapped, 12) / 2 ** (32 - host.length)) === Math.floor(host.base / 2 ** (32 - host.length));
			}
			return Math.floor(value / 2 ** (32 - host.length)) === Math.floor(host.base / 2 ** (32 - host.length));
		}
		case 'cidr6': {
			const bytes = parseIPv6(address);
			return bytes !== null && cidr6Contains(host.base, host.length, bytes);
		}
	}
}

// ---------------------------------------------------------------------------------------------------------------------------------
// policy

/** An address in one canonical spelling (IPv4-mapped unwrapped, IPv6 expanded, zone dropped), for comparing addresses as machines see them. */
export function canonicalAddress(address: string): string {
	const bare = address.includes('%') ? address.slice(0, address.indexOf('%')) : address;
	if (isIP(bare) === 4) return bare;
	const bytes = parseIPv6(bare);
	if (bytes === null) return bare.toLowerCase();
	if (zeroRun(bytes, 0, 10) && bytes[10] === 0xff && bytes[11] === 0xff) return `${bytes[12]}.${bytes[13]}.${bytes[14]}.${bytes[15]}`;
	return Array.from({ length: 8 }, (_, index) => ((bytes[index * 2] << 8) | bytes[index * 2 + 1]).toString(16)).join(':');
}

export interface PolicyOptions {
	/** Address classes that need no rule. Default: only `public`. */
	allowClasses?: AddressClass[];
	/** Rules that open a loopback, private, CGNAT or link-local destination (or add a name) beyond `allowClasses`. */
	allow?: string[];
	/** Rules that refuse a destination whatever else says; checked first. */
	deny?: string[];
	/** Ports always refused. Default: 25 (mail submission from a user's address is the abuse a gateway most often gets). */
	denyPorts?: number[];
	/** When given, the only ports a connection may use. */
	allowPorts?: number[];
	/** Names the gateway answers itself, e.g. `host.docker.internal` -> `127.0.0.1`. Still subject to the rules above. */
	aliases?: Record<string, string>;
	/** Classes an allow rule may open. Default loopback, private and CGNAT; `[]` makes a shared gateway public-only whatever its rules say. */
	overridable?: AddressClass[];
	/** The addresses of the machine the gateway runs on (default: its network interfaces). They are the machine itself, never "public". */
	ownAddresses?: () => string[];
}

export interface Candidate {
	address: string;
	family: 4 | 6;
}

export type Verdict =
	| { ok: true; candidates: Array<Candidate & { class: AddressClass }> }
	| { ok: false; code: 'EPOLICY'; reason: string };

export class Policy {
	private readonly allowClasses: ReadonlySet<AddressClass>;
	private readonly allow: Rule[];
	private readonly deny: Rule[];
	private readonly denyPorts: ReadonlySet<number>;
	private readonly allowPorts: ReadonlySet<number> | null;
	readonly aliases: ReadonlyMap<string, string>;
	private readonly overridable: ReadonlySet<AddressClass>;
	private readonly ownPorts = new Set<number>();
	private readonly exposurePorts = new Set<number>();
	private readonly ownAddressList: () => string[];
	private ownCache: { at: number; keys: Set<string> } | null = null;

	constructor(options: PolicyOptions = {}) {
		this.overridable = new Set(options.overridable ?? DEFAULT_OVERRIDABLE);
		this.ownAddressList = options.ownAddresses ?? (() => Object.values(networkInterfaces()).flatMap((list) => (list ?? []).map((entry) => entry.address)));
		this.allowClasses = new Set(options.allowClasses ?? ['public']);
		this.allow = (options.allow ?? []).map(parseRule);
		this.deny = (options.deny ?? []).map(parseRule);
		this.denyPorts = new Set(options.denyPorts ?? [25]);
		this.allowPorts = options.allowPorts === undefined ? null : new Set(options.allowPorts);
		this.aliases = new Map(Object.entries(options.aliases ?? {}).map(([name, address]) => [name.toLowerCase(), address]));
	}

	/** The address a name stands for when the gateway answers it itself, or undefined. */
	alias(name: string): string | undefined {
		return this.aliases.get(name.toLowerCase().replace(/\.$/, ''));
	}

	/** What a client may be told about this policy (never the allow rules or their number: they name the operator's internal hosts). */
	summary(): { allowClasses: string[]; aliases: string[] } {
		return { allowClasses: [...this.allowClasses], aliases: [...this.aliases.keys()] };
	}

	/** Whether `address` belongs to the machine the gateway runs on (its interfaces, refreshed every 10 s): a public-looking address of its own is still itself. */
	private isOwnAddress(address: string): boolean {
		const now = Date.now();
		if (this.ownCache === null || now - this.ownCache.at > 10_000) this.ownCache = { at: now, keys: new Set(this.ownAddressList().map(canonicalAddress)) };
		return this.ownCache.keys.has(canonicalAddress(address));
	}

	private classOf(address: string): AddressClass | null {
		const cls = classifyAddress(address);
		return cls === 'public' && this.isOwnAddress(address) ? 'loopback' : cls;
	}

	/** A port this gateway's own web server listens on: nothing on a loopback or private address may be dialled there (the dev server behind it is not a database). */
	denyOwnPort(port: number): void {
		this.ownPorts.add(port);
	}

	/** A loopback bridge port an exposure owns. Unlike the web server port it is released when the exposure closes. */
	denyExposurePort(port: number): void {
		this.exposurePorts.add(port);
	}

	releaseExposurePort(port: number): void {
		this.exposurePorts.delete(port);
	}

	private isOwnPort(port: number): boolean {
		return this.ownPorts.has(port) || this.exposurePorts.has(port);
	}

	/** Whether an address a name resolved to may be shown to the container: its class is open, or an allow rule covers it on some port. */
	visible(name: string, address: string): boolean {
		const cls = this.classOf(address);
		if (cls === null || cls === 'metadata') return false;
		if (this.allowClasses.has(cls)) return true;
		return this.overridable.has(cls) && this.allow.some((rule) => ruleMatches(rule, name, address, null));
	}

	/** Port-only check, before any resolution happens. */
	checkPort(port: number): Verdict | null {
		if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, code: 'EPOLICY', reason: `port ${String(port)} is not a valid destination port` };
		if (this.denyPorts.has(port)) return { ok: false, code: 'EPOLICY', reason: `port ${port} is refused by the gateway policy` };
		if (this.allowPorts !== null && !this.allowPorts.has(port)) return { ok: false, code: 'EPOLICY', reason: `port ${port} is not in the gateway's allowed ports` };
		return null;
	}

	/**
	 * Decides on the addresses `name` resolved to. Every candidate that passes is returned, in the order given, so the caller can try
	 * them one after another (it must connect to the returned ADDRESS and never resolve the name again).
	 */
	evaluate(name: string, port: number, resolved: Candidate[]): Verdict {
		const portVerdict = this.checkPort(port);
		if (portVerdict !== null) return portVerdict;
		const accepted: Array<Candidate & { class: AddressClass }> = [];
		let firstRefusal = '';
		for (const candidate of resolved) {
			const cls = this.classOf(candidate.address);
			if (cls === null) {
				firstRefusal ||= `"${candidate.address}" is not an IP address`;
				continue;
			}
			if (cls === 'metadata') {
				firstRefusal ||= `${candidate.address} is a cloud metadata address`;
				continue;
			}
			if (this.deny.some((rule) => ruleMatches(rule, name, candidate.address, port))) {
				firstRefusal ||= `${name}:${port} (${candidate.address}) matches a deny rule`;
				continue;
			}
			if (cls !== 'public' && this.isOwnPort(port)) {
				firstRefusal ||= `port ${port} is this gateway's own web server`;
				continue;
			}
			if (this.allowClasses.has(cls)) {
				accepted.push({ ...candidate, class: cls });
				continue;
			}
			if (this.overridable.has(cls) && this.allow.some((rule) => ruleMatches(rule, name, candidate.address, port))) {
				accepted.push({ ...candidate, class: cls });
				continue;
			}
			firstRefusal ||= `${candidate.address} is a ${cls} address and no allow rule covers ${name}:${port}`;
		}
		if (accepted.length === 0) return { ok: false, code: 'EPOLICY', reason: firstRefusal || `${name} did not resolve to any address` };
		return { ok: true, candidates: accepted };
	}
}
