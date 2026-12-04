/**
 * A virtual NIC for one browser tab: an explicit, immutable value that names the tab's own local
 * addresses, the names that resolve to them, and (optionally) the HTTP proxy bound to it.
 *
 * A NIC never invents a public name. The host and URL of an exposure belong to the gateway:
 * `proxyNicFromExposed` copies them out of the gateway's `Exposed` answer, and `bindProxyNic` asks
 * `Uplink.expose` for that answer with only `kind` and `targetPort` -- the `bind`, `port` and `label`
 * fields of `ExposeRequest` are never sent. Every lookup is total: an unregistered or malformed name
 * answers `undefined`, never an exception and never a made-up address or URL.
 *
 * There is no module-level registry: each NIC is a value, each attachment takes the hub it mutates
 * explicitly, and no NIC shares mutable state with another. There is no `unbind`/unsubscribe: the
 * hub's name table and gateway-name set are append-only, so one could not be total and disjoint
 * without changing the semantics of callers that never use a NIC. The `UplinkExposure` capability
 * that `bindProxyNic` returns stays explicit, so `exposure.unexpose()` is the caller's own call.
 */
import type { Exposed, ExposeRequest } from '../uplink/protocol';
import type { Uplink, UplinkExposure, UplinkExposureHandlers } from '../uplink/types';
import type { VirtualNetwork } from './hub';

/** One label of a host name: letters, digits and hyphens, neither empty nor starting or ending in '-'. */
const NIC_LABEL = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i;
const OCTET = /^\d{1,3}$/;

/** What a caller may choose when it makes a NIC: its own local names and addresses, never a proxy. */
export interface VirtualNicSpec {
    /** The tab's own name inside the virtual network; not a gateway-minted public host. */
    readonly name: string;
    /** This NIC's own local addresses; the first is the one its names and proxy bind to. */
    readonly addresses: readonly string[];
    /** Other names that resolve to the same NIC address. */
    readonly aliases?: readonly string[];
}

/** The gateway-minted HTTP exposure this NIC's own address answers. */
export interface NicProxyBinding {
    readonly kind: 'http';
    /** This NIC's own address, the one the proxy is bound to. */
    readonly address: string;
    /** The gateway's port for the URL, or null when the minted base has none. */
    readonly port: number | null;
    /** The container port the gateway relays to (the exposure's `targetPort`). */
    readonly targetPort: number;
    /** Copied verbatim from `Exposed.host`: the `<label>.localhost` name. */
    readonly host: string;
    /** Copied verbatim from `Exposed.url`: the full URL the browser tab opens. */
    readonly url: string | null;
}

export interface VirtualNic {
    /** Normalised host name of the NIC itself. */
    readonly name: string;
    readonly addresses: readonly string[];
    readonly aliases: readonly string[];
    readonly proxy: NicProxyBinding | undefined;
}

/** The answer to a name lookup: the NIC's own address, and the proxy's target when the name is its public host. */
export interface NicNameRecord {
    /** The normalised name that matched. */
    readonly name: string;
    readonly address: string;
    readonly port: number | null;
    readonly targetPort: number | null;
    readonly url: string | null;
    readonly proxy: boolean;
}

/** What `attachNicToNetwork` actually put into the explicitly-passed hub. */
export interface NicAttachment {
    readonly attached: boolean;
    readonly address: string;
    readonly names: readonly string[];
    readonly gatewayNames: readonly string[];
    /** Empty on success; a fixed reason on a refused attachment, never an exception detail. */
    readonly reason: string;
}

/** Normalises a name the way the hub's gateway-name set does: lower case, one trailing dot removed. */
export function normalizeNicName(name: unknown): string | undefined {
    if (typeof name !== 'string' || name.length === 0 || name.length > 253) return undefined;
    const key = name.toLowerCase().replace(/\.$/, '');
    if (key.length === 0 || key.length > 253) return undefined;
    const labels = key.split('.');
    if (labels.some((label) => !NIC_LABEL.test(label))) return undefined;
    return key;
}

/** An address local to this container, so a NIC cannot claim a public address of its own. */
function localAddress(value: unknown): string | undefined {
    if (value === '::1') return value;
    if (typeof value !== 'string') return undefined;
    const parts = value.split('.');
    if (parts.length !== 4 || parts[0] !== '127') return undefined;
    for (const part of parts) {
        if (!OCTET.test(part) || (part.length > 1 && part[0] === '0') || Number(part) > 255) return undefined;
    }
    return value;
}

function portNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535;
}

function readAddresses(value: unknown): readonly string[] | undefined {
    if (!Array.isArray(value) || value.length === 0) return undefined;
    const addresses: string[] = [];
    for (const entry of value) {
        const address = localAddress(entry);
        if (address === undefined || addresses.includes(address)) return undefined;
        addresses.push(address);
    }
    return Object.freeze(addresses);
}

function readAliases(value: unknown, name: string): readonly string[] | undefined {
    if (value === undefined) return Object.freeze([]);
    if (!Array.isArray(value)) return undefined;
    const aliases: string[] = [];
    for (const entry of value) {
        const alias = normalizeNicName(entry);
        if (alias === undefined || alias === name || aliases.includes(alias)) return undefined;
        aliases.push(alias);
    }
    return Object.freeze(aliases);
}

/**
 * Reads the three values the gateway alone mints. The URL is only checked against the minted host
 * and port here; it is returned verbatim, never rebuilt from a NIC name, a port or guest input.
 */
function readMinted(value: { host?: unknown; port?: unknown; url?: unknown }): { host: string; port: number | null; url: string | null } | undefined {
    const host = normalizeNicName(value.host);
    if (host === undefined || typeof value.host !== 'string' || value.host !== host) return undefined;
    if (!(value.port === null || portNumber(value.port))) return undefined;
    const port = value.port === null ? null : value.port;
    const url = value.url === undefined || value.url === null ? null : value.url;
    if (url !== null) {
        if (typeof url !== 'string') return undefined;
        let parsed: URL;
        try { parsed = new URL(url); } catch { return undefined; }
        if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.hostname !== host
            || parsed.port !== (port === null ? '' : String(port)) || parsed.username !== '' || parsed.password !== '') return undefined;
    }
    return { host, port, url };
}

/** A defensive copy of one gateway `Exposed` answer; undefined for anything that is not a usable http exposure. */
export function readExposedInfo(value: unknown): Exposed | undefined {
    if (typeof value !== 'object' || value === null) return undefined;
    const candidate = value as Record<string, unknown>;
    if (typeof candidate.id !== 'number' || !Number.isInteger(candidate.id) || candidate.id <= 0
        || candidate.kind !== 'http' || !portNumber(candidate.targetPort)) return undefined;
    const minted = readMinted(candidate);
    if (minted === undefined || minted.url === null) return undefined;
    return Object.freeze({
        id: candidate.id,
        kind: 'http' as const,
        targetPort: candidate.targetPort,
        host: minted.host,
        port: minted.port,
        url: minted.url,
    });
}

function readProxy(value: unknown, addresses: readonly string[]): NicProxyBinding | undefined | null {
    if (value === undefined) return undefined;
    if (typeof value !== 'object' || value === null) return null;
    const candidate = value as Record<string, unknown>;
    const minted = readMinted(candidate);
    if (candidate.kind !== 'http' || minted === undefined || minted.url === null || candidate.address !== addresses[0]
        || !portNumber(candidate.targetPort)) return null;
    return Object.freeze({
        kind: 'http' as const,
        address: addresses[0],
        port: minted.port,
        targetPort: candidate.targetPort,
        host: minted.host,
        url: minted.url,
    });
}

/** Validates a value that claims to be a NIC; every NIC operation is total on arbitrary input. */
function readNic(value: unknown): VirtualNic | undefined {
    if (typeof value !== 'object' || value === null) return undefined;
    const candidate = value as Record<string, unknown>;
    const name = normalizeNicName(candidate.name);
    if (name === undefined) return undefined;
    const addresses = readAddresses(candidate.addresses);
    const aliases = readAliases(candidate.aliases, name);
    if (addresses === undefined || aliases === undefined) return undefined;
    const proxy = readProxy(candidate.proxy, addresses);
    if (proxy === null) return undefined;
    if (proxy !== undefined) {
        const host = normalizeNicName(proxy.host);
        if (host === undefined || host === name || aliases.includes(host)) return undefined;
    }
    return { name, addresses, aliases, proxy };
}

/** Makes one NIC value. Invalid names, aliases or addresses answer `undefined` instead of throwing. */
export function createVirtualNic(spec: VirtualNicSpec): VirtualNic | undefined {
    const candidate: unknown = spec;
    if (typeof candidate !== 'object' || candidate === null) return undefined;
    const value = candidate as Record<string, unknown>;
    const name = normalizeNicName(value.name);
    if (name === undefined) return undefined;
    const addresses = readAddresses(value.addresses);
    const aliases = readAliases(value.aliases, name);
    if (addresses === undefined || aliases === undefined || value.proxy !== undefined) return undefined;
    return Object.freeze({ name, addresses, aliases, proxy: undefined });
}

/** Pure, total name lookup on one NIC: case-insensitive, one trailing dot accepted, unknown names undefined. */
export function lookupNicName(nic: VirtualNic, name: unknown): NicNameRecord | undefined {
    const found = readNic(nic);
    const key = normalizeNicName(name);
    if (found === undefined || key === undefined) return undefined;
    if (key === found.name || found.aliases.includes(key)) {
        return Object.freeze({ name: key, address: found.addresses[0], port: null, targetPort: null, url: null, proxy: false });
    }
    const proxy = found.proxy;
    if (proxy !== undefined && key === normalizeNicName(proxy.host)) {
        return Object.freeze({
            name: key,
            address: proxy.address,
            port: proxy.port,
            targetPort: proxy.targetPort,
            url: proxy.url,
            proxy: true,
        });
    }
    return undefined;
}

/** Binds a proxy to a NIC from the gateway's own `Exposed` values; returns a new NIC, leaving the input intact. */
export function proxyNicFromExposed(nic: VirtualNic, exposed: Exposed | unknown): VirtualNic | undefined {
    const found = readNic(nic);
    if (found === undefined || found.proxy !== undefined) return undefined;
    const info = readExposedInfo(exposed);
    if (info === undefined) return undefined;
    const host = normalizeNicName(info.host);
    if (host === undefined || host === found.name || found.aliases.includes(host)) return undefined;
    const proxy = readProxy({
        kind: 'http',
        address: found.addresses[0],
        port: info.port,
        targetPort: info.targetPort,
        host: info.host,
        url: info.url,
    }, found.addresses);
    if (proxy === undefined || proxy === null) return undefined;
    return Object.freeze({ name: found.name, addresses: found.addresses, aliases: found.aliases, proxy });
}

/** The capability `bindProxyNic` hands back on success: a new NIC and the exposure it was built from. */
export interface ProxyNicBinding {
    readonly nic: VirtualNic;
    readonly exposure: UplinkExposure;
    /** Defensive copy of the gateway-minted answer the NIC's proxy was built from. */
    readonly exposed: Exposed;
}

export interface BindProxyNicOptions {
    readonly nic: VirtualNic;
    readonly uplink: Uplink;
    readonly targetPort: number;
    /** The caller owns the exposure's handlers; nothing is registered implicitly. */
    readonly handlers: UplinkExposureHandlers;
}

export type ProxyNicResult =
    | { readonly ok: true; readonly binding: ProxyNicBinding }
    | { readonly ok: false; readonly reason: string };

/**
 * Asks the explicitly-passed uplink for an http exposure and builds a proxy-bound NIC from the
 * answer. Only `kind` and `targetPort` are sent; host, port and URL come from `UplinkExposure.info`.
 * A refused or unusable answer is a total failure result, with the exposure capability disposed.
 */
export async function bindProxyNic(options: BindProxyNicOptions): Promise<ProxyNicResult> {
    const candidate: unknown = options;
    if (typeof candidate !== 'object' || candidate === null) return { ok: false, reason: 'invalid binding options' };
    const value = candidate as Record<string, unknown>;
    const uplink = value.uplink as { expose?: unknown } | undefined;
    const handlers = value.handlers as Record<string, unknown> | undefined;
    if (!portNumber(value.targetPort) || uplink === undefined || typeof uplink.expose !== 'function'
        || handlers === undefined || typeof handlers.onInbound !== 'function'
        || typeof handlers.onExposed !== 'function' || typeof handlers.onClose !== 'function') {
        return { ok: false, reason: 'invalid binding options' };
    }
    if (readNic(value.nic) === undefined) return { ok: false, reason: 'invalid nic' };
    const request: ExposeRequest = { kind: 'http', targetPort: value.targetPort };
    let exposure: UplinkExposure;
    try {
        exposure = await (uplink as Uplink).expose(request, handlers as unknown as UplinkExposureHandlers);
    } catch {
        return { ok: false, reason: 'the uplink refused the exposure' };
    }
    const info = typeof exposure === 'object' && exposure !== null
        ? readExposedInfo((exposure as { info?: unknown }).info) : undefined;
    const bound = info === undefined ? undefined : proxyNicFromExposed(value.nic as VirtualNic, info);
    if (info === undefined || bound === undefined) {
        if (typeof (exposure as { unexpose?: unknown } | null)?.unexpose === 'function') {
            try { void Promise.resolve(exposure.unexpose()).then(() => undefined, () => undefined); }
            catch { /* the exposure capability is disposed either way */ }
        }
        return { ok: false, reason: 'the gateway answer was not a usable http exposure' };
    }
    return { ok: true, binding: Object.freeze({ nic: bound, exposure, exposed: info }) };
}

/**
 * Attaches one NIC to an explicitly-passed hub: its own names enter the name table at its own
 * address, and a gateway-minted proxy host is marked as one the gateway answers. Callers that never
 * attach a NIC keep exactly the name table, address folding and bind/connect semantics they had.
 */
export function attachNicToNetwork(network: VirtualNetwork, nic: VirtualNic): NicAttachment {
    const refused = (reason: string): NicAttachment => Object.freeze({
        attached: false, address: '', names: Object.freeze([]), gatewayNames: Object.freeze([]), reason,
    });
    const found = readNic(nic);
    const hub: unknown = network;
    if (found === undefined) return refused('invalid nic');
    if (typeof hub !== 'object' || hub === null
        || typeof (hub as { registerHost?: unknown }).registerHost !== 'function'
        || typeof (hub as { markGatewayName?: unknown }).markGatewayName !== 'function') return refused('invalid hub');
    const target = hub as VirtualNetwork;
    const address = found.addresses[0];
    const names = [found.name, ...found.aliases];
    const gatewayNames: string[] = [];
    try {
        for (const name of names) target.registerHost(name, address);
        if (found.proxy !== undefined) {
            const key = normalizeNicName(found.proxy.host);
            if (key !== undefined) {
                target.markGatewayName(found.proxy.host);
                gatewayNames.push(key);
            }
        }
    } catch {
        return refused('the hub refused the attachment');
    }
    return Object.freeze({ attached: true, address, names: Object.freeze(names), gatewayNames: Object.freeze(gatewayNames), reason: '' });
}
