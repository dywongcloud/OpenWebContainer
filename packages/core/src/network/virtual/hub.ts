/**
 * In-container virtual network: loopback TCP and UDP between the processes of one container,
 * plus host-originated connections (the HTTP preview path).
 *
 * Nothing leaves the browser by itself. A connect or send to an address that is not local to the
 * container fails (ENETUNREACH) or is dropped, as UDP is -- unless an uplink (a gateway host the
 * embedder configured, see network/uplink) carries TCP connections out; UDP never leaves.
 * "Local" means the loopback range
 * (127.0.0.0/8, ::1, localhost), the wildcard, and any address registered with registerHost.
 * Names resolve through that table first; the guest falls back to dns.lookup for any other name.
 *
 * Deliveries into guests are scheduled as macrotasks, so a guest is never re-entered from
 * inside its own host call.
 */
/// <reference lib="es2021.weakref" />
import type { Uplink, UplinkStream } from '../uplink/types';
import type { ListenerEvent, ListenerInfo, ListenerObserver } from './host-http';
import { attachNicToNetwork, type NicAttachment, type VirtualNic } from './nic';
/** The same lifecycle types are part of the hub's surface as well as the host-http helper's. */
export type { ListenerEvent, ListenerInfo, ListenerObserver } from './host-http';
/** One browser tab's virtual NIC, made and attached explicitly; no caller is required to use one. */
export type { NicAttachment, NicNameRecord, NicProxyBinding, VirtualNic, VirtualNicSpec } from './nic';

/** Receives events for one owner (a guest process, or the host itself). */
export interface VirtualSink {
    deliver(targetId: number, name: string, payload: unknown): void;
    /**
     * An event whose payload is bytes. The bytes reach the guest as an ArrayBuffer, with `meta` — when
     * it is not undefined — as the JSON for the rest of the event, so a chunk of a TCP stream or a
     * UDP datagram crosses the bridge without a base64 round trip at either end.
     */
    deliverBytes?(targetId: number, name: string, bytes: Uint8Array, meta?: unknown): void;
    holdRef(delta: number): void;
}

export interface VirtualNetworkDeps {
    sinkFor(pid: number): VirtualSink | undefined;
}

export type VirtualProtocol = 'tcp' | 'udp';
export type VirtualFamily = 'IPv4' | 'IPv6';

/** Owner pid for connections and sockets created by the host (preview requests). */
export const HOST_PID = 0;

const WILDCARD_ADDRESSES = new Set(['', '0.0.0.0', '::']);
const LOOPBACK_NAMES = new Set(['localhost', '127.0.0.1', '::1']);
/** A plain IPv4 literal, the spelling an IPv6 socket cannot bind or send to (host Node 24.15
    answers EINVAL for it): the mapped '::ffff:127.0.0.1' carries a colon and so is IPv6 text. */
const V4_DOTTED = /^\d{1,3}(\.\d{1,3}){3}$/;
/** Longest path a `sockaddr_un` holds on this platform (macOS): a longer bind is EINVAL. Measured
    against host Node 24.15, which binds a 104-byte path and refuses 105 with EINVAL. */
const UNIX_PATH_MAX = 104;

interface Endpoint {
    ownerPid: number;
    address: string;
    port: number;
    targetId?: number;
    pending: Array<{ name: string; payload: unknown; bytes?: Uint8Array }>;
}

interface Listener {
    id: number;
    ownerPid: number;
    protocol: VirtualProtocol;
    family: VirtualFamily;
    address: string;
    port: number;
    targetId: number;
    /** Set for a unix domain socket: the path it is bound at, which is also its `address`. */
    path?: string;
}

interface Connection {
    id: number;
    local: Endpoint;
    remote?: Connection;
    closed: boolean;
    /** This side has sent its end-of-stream (half-close). */
    writeEnded: boolean;
    /** Set for a unix domain socket: the path the connection was made over. */
    path?: string;
    /** Server side: the listener that accepted it. */
    listenerId?: number;
    /** Server side: its 'connection' event is not delivered yet, so its owner may still attach it. */
    offerPending?: boolean;
    /** Client side: its 'connect' event is not delivered yet, so the peer has not been established. */
    connectPending?: boolean;
    /**
     * Server side of a host-owned listener, left unattached by its 'connection' delivery: the host may
     * attach it later, for as long as it keeps that event's payload.
     */
    claimable?: boolean;
    /** Set for a connection the uplink carries: its far end is a socket the gateway holds, not a Connection of this hub. */
    external?: ExternalLink;
}

/** The uplink side of a connection that left the container. */
interface ExternalLink {
    stream: UplinkStream;
    host: string;
    port: number;
    /** The gateway reported the destination reached. */
    connected: boolean;
    /** The peer's end-of-stream was delivered to the guest. */
    endDelivered: boolean;
    /** A failure was already reported, so nothing else is. */
    failed: boolean;
    /** The guest asked to stop receiving: events wait here, in order, until it resumes (the gateway is not credited for bytes held). */
    paused: boolean;
    held: Array<{ name: string; payload?: unknown; bytes?: Uint8Array; endpoint?: Endpoint }>;
    /** write() answered 'wait': the guest gets 'drain' when the uplink's queue is short again. */
    waiting: boolean;
}

/** errno values (macOS numbering, like the rest of this hub) for the codes an uplink failure can carry. */
const UPLINK_ERRNO: Record<string, number> = {
    ECONNREFUSED: -61, ECONNRESET: -54, ETIMEDOUT: -60, ENETUNREACH: -51, EHOSTUNREACH: -65, EACCES: -13,
    ENOTFOUND: -3008, ENOBUFS: -55, EADDRINUSE: -48, EPROTO: -100, ENOTSUP: -45, EINVAL: -22,
};

/** Bytes a guest may have written to an uplink connection that the gateway has not yet taken, before the connection is failed. */
const UPLINK_QUEUE_LIMIT = 64 * 1024 * 1024;

export interface ListenRequest {
    ownerPid: number;
    protocol: VirtualProtocol;
    address?: string;
    port: number;
    targetId: number;
    family?: VirtualFamily;
}

export interface ListenResult {
    id: number;
    address: string;
    port: number;
}

export interface ConnectRequest {
    ownerPid: number;
    address: string;
    port: number;
    targetId: number;
    localPort?: number;
    /** The name the guest resolved `address` from, when it came from DNS: an uplink dials the name, so its own resolver decides. */
    hostname?: string;
    /**
     * The real peer of a host-originated inbound connection. Informational only: it appears in the
     * 'connection' event's remoteAddress/remotePort and never takes part in routing or binding.
     */
    remote?: { address: string; port: number };
}

export interface ConnectResult {
    id: number;
    /* A unix connection has no addresses: both of its ends report none, as Node's do. */
    localAddress?: string;
    localPort?: number;
    remoteAddress?: string;
    remotePort?: number;
}

export class VirtualNetworkError extends Error {
    constructor(readonly code: string, message: string) {
        super(message);
        this.name = 'Error';
    }
}

/** One IPv6 group in hexadecimal text; a dotted IPv4 tail is recognised separately. */
const V6_GROUP = /^[0-9a-f]{1,4}$/i;

/** A dotted IPv4 literal in canonical spelling: a leading zero in an octet is not an address. */
function isV4Literal(address: string): boolean {
    if (!V4_DOTTED.test(address)) return false;
    return address.split('.').every((part) => (part.length === 1 || part[0] !== '0') && Number(part) <= 255);
}

/**
 * A plain IPv6 literal: exactly eight groups without '::', or fewer than eight with one '::' that
 * stands for at least one zero group. An embedded dotted IPv4 tail counts as two groups and may only
 * end the address. Zone ids and any other name are refused, so the reported peer is always an IP.
 */
function isV6Literal(address: string): boolean {
    if (!address.includes(':') || address.includes('%')) return false;
    const halves = address.split('::');
    if (halves.length > 2) return false;
    const head = halves[0] === '' ? [] : halves[0].split(':');
    const tail = halves.length === 2 && halves[1] !== '' ? halves[1].split(':') : [];
    const groups = head.concat(tail);
    if (groups.length === 0) return halves.length === 2;
    let count = 0;
    for (let index = 0; index < groups.length; index++) {
        const group = groups[index];
        if (group.includes('.')) {
            if (index !== groups.length - 1 || !isV4Literal(group)) return false;
            count += 2;
        } else {
            if (!V6_GROUP.test(group)) return false;
            count += 1;
        }
    }
    return halves.length === 2 ? count < 8 : count === 8;
}

/** Validates the informational peer before any hub record is made; a bad peer is EINVAL. */
function checkedRemote(remote: ConnectRequest['remote']): { address: string; port: number } | undefined {
    if (remote === undefined) return undefined;
    const candidate: unknown = remote;
    if (typeof candidate !== 'object' || candidate === null) {
        throw new VirtualNetworkError('EINVAL', 'invalid argument remote');
    }
    const address: unknown = (candidate as { address?: unknown }).address;
    const port: unknown = (candidate as { port?: unknown }).port;
    if (typeof address !== 'string' || !(isV4Literal(address) || isV6Literal(address))
        || typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
        throw new VirtualNetworkError('EINVAL', 'invalid argument remote');
    }
    return { address, port };
}

/** A plain copy of a binding for an observer, keeping the stored wildcard address as it is. */
function listenerInfo(listener: Listener): ListenerInfo {
    const info: ListenerInfo = {
        id: listener.id,
        ownerPid: listener.ownerPid,
        protocol: listener.protocol,
        family: listener.family,
        address: listener.address,
        port: listener.port,
    };
    if (listener.path !== undefined) info.path = listener.path;
    return info;
}

/** One end of a connection, as `ifconfig` prints it. */
function endpointText(endpoint: Endpoint): string {
    return `${displayAddress(endpoint.address)}:${endpoint.port}`;
}

/** What the hub is carrying at one instant: its bindings, its connections and its name table. */
export interface HubState {
    /** Every address a binding or a connection holds, deduplicated and sorted. */
    addresses: string[];
    /** The TCP listeners and UDP sockets the hub holds, in the order it took them. */
    listeners: { protocol: VirtualProtocol; address: string; port: number }[];
    /** The connections that are open, each as its two ends. */
    connections: { local: string; remote: string }[];
    /** The names `registerHost` gave it. */
    hosts: { name: string; address: string }[];
}

export class VirtualNetwork {
    private listeners = new Map<number, Listener>();
    private udpSockets = new Map<number, Listener>();
    private connections = new Map<number, Connection>();
    /** Unix domain socket bindings, by the path they are bound at. */
    private unixSockets = new Map<string, Listener>();
    private hosts = new Map<string, string>();
    private hostSink?: VirtualSink;
    /** Explicit subscribers to the lifecycle of every TCP listener and UDP socket in this hub. */
    private listenerObservers = new Set<ListenerObserver>();
    private uplink?: Uplink;
    /** Names the gateway answers itself (host.docker.internal): dialled by name even though their address is a loopback one. */
    private readonly gatewayNames = new Set<string>();
    private nextId = 1;
    private nextEphemeralPort = 49152;
    /** Releases a claimable connection once the 'connection' payload the host was given is collected. */
    private readonly unclaimed = new FinalizationRegistry<number>((id) => this.release(id));

    constructor(private deps: VirtualNetworkDeps) { }

    /** Sink for host-originated owners (HOST_PID). */
    setHostSink(sink: VirtualSink): void {
        this.hostSink = sink;
    }

    /** Subscribes to listener lifecycle on this hub. Returns the unsubscribe function. */
    watchListeners(observer: ListenerObserver): () => void {
        const candidate: unknown = observer;
        if (typeof candidate !== 'object' || candidate === null
            || typeof (candidate as ListenerObserver).change !== 'function'
            || typeof (candidate as ListenerObserver).fail !== 'function') {
            throw new VirtualNetworkError('EINVAL', 'invalid argument listener observer');
        }
        this.listenerObservers.add(observer);
        return () => {
            this.listenerObservers.delete(observer);
        };
    }

    /**
     * Fires one event after the listener tables have been mutated. An observer whose `change` throws
     * is unregistered and told through `fail`; a throwing `fail` is propagated on a microtask, so a
     * failing observer can never turn a guest bind or close into a capability failure.
     */
    private notifyListeners(event: ListenerEvent): void {
        for (const observer of [...this.listenerObservers]) {
            try {
                observer.change(event);
            } catch (error) {
                this.listenerObservers.delete(observer);
                try {
                    observer.fail(error);
                } catch (failure) {
                    queueMicrotask(() => { throw failure; });
                }
            }
        }
    }

    registerHost(name: string, address: string): void {
        this.hosts.set(name.toLowerCase(), address);
    }

    /** Gives the container a way out: connects to addresses that are not local go through `uplink` instead of failing ENETUNREACH. */
    setUplink(uplink: Uplink | undefined): void {
        this.uplink = uplink;
    }

    getUplink(): Uplink | undefined {
        return this.uplink;
    }

    /** `name` is one the gateway answers itself: a connect to it goes to the gateway whatever address it was given. */
    markGatewayName(name: string): void {
        this.gatewayNames.add(name.toLowerCase().replace(/\.$/, ''));
    }

    /**
     * Attaches one browser tab's NIC: its own names enter the name table at its own address, and a
     * gateway-minted proxy host is marked as a gateway name. Callers that never attach a NIC keep
     * the name table, address folding and bind/connect semantics they had.
     */
    attachNic(nic: VirtualNic): NicAttachment {
        return attachNicToNetwork(this, nic);
    }

    /** True for a name the container itself answers: the loopback names and the names of its own table. */
    private isLocalName(name: string): boolean {
        const key = name.toLowerCase().replace(/\.$/, '');
        return LOOPBACK_NAMES.has(key) || this.hosts.has(key);
    }

    /** Virtual name table lookup; loopback names always resolve to 127.0.0.1 (or ::1). */
    resolveHost(name: string): string | undefined {
        const key = name.toLowerCase();
        if (LOOPBACK_NAMES.has(key)) return key === '127.0.0.1' ? '127.0.0.1' : '::1';
        return this.hosts.get(key);
    }

    /**
     * Binds a TCP listener or UDP socket. Port 0 allocates an ephemeral port.
     * Throws EADDRINUSE when an overlapping binding exists, EADDRNOTAVAIL for a non-local address.
     */
    listen(request: ListenRequest): ListenResult {
        const protocol = request.protocol;
        /* Only TCP carries unix sockets: a UDP bind of a name is an internet bind of that name, and
           reading it as a path bound a datagram socket to a file the guest never asked for. */
        const path = protocol === 'tcp' ? unixPathOf(request.address) : undefined;
        if (path !== undefined) return this.listenUnix(request, path);
        const address = this.hubAddress(request.address);
        /* A caller that names no family is binding by address, so the family follows the address:
           '::1' is an IPv6 bind. Both wildcards fold to '', so the family is read from the address
           the caller named, before the fold: a bind on '::' is dual-stack and takes an IPv4 client,
           where one on '0.0.0.0' takes none. (net.listen passes no family; dgram's does.) */
        const family = request.family ?? hubFamilyOf(request.address ?? '');
        /* The IPv4-mapped loopback is bindable in either protocol, as it is on a host: a TCP bind of
           '::ffff:127.0.0.1' listens on the IPv4 loopback under its IPv6 spelling, is reached by a
           client dialling '127.0.0.1' (which it accepts as '::ffff:127.0.0.1'/IPv6) and by one
           dialling the mapped literal, and refuses '::1'. It used to be granted to UDP alone, so a
           TCP bind of it was EADDRNOTAVAIL where host Node 24.15 binds it. */
        if (!this.isLocal(address) && mappedLoopback(address) === null) {
            throw new VirtualNetworkError('EADDRNOTAVAIL', `address not available ${displayAddress(address)}`);
        }
        /* A UDP socket binds in its own family and no other: a udp6 socket handed '127.0.0.1' is the
           host's EINVAL, as a udp4 one handed '::1' or '::ffff:127.0.0.1' is -- uv__udp_bind reads
           the literal in the socket's own family and finds no address there. */
        if (protocol === 'udp' && request.address !== undefined && request.address !== '') {
            const asIPv6 = request.address.includes(':');
            if ((family === 'IPv4' && asIPv6) || (family === 'IPv6' && V4_DOTTED.test(request.address))) {
                throw new VirtualNetworkError('EINVAL', `invalid argument ${request.address}`);
            }
        }
        const port = request.port || this.allocatePort(protocol, family, address);
        if (this.conflicts(protocol, family, address, port)) {
            throw new VirtualNetworkError('EADDRINUSE', `address already in use ${displayAddress(address)}:${port}`);
        }
        const id = this.nextId++;
        const table = protocol === 'tcp' ? this.listeners : this.udpSockets;
        const listener: Listener = { id, ownerPid: request.ownerPid, protocol, family, address, port, targetId: request.targetId };
        table.set(id, listener);
        this.notifyListeners({ kind: 'listen', info: listenerInfo(listener) });
        return { id, address: displayAddress(address), port };
    }

    /**
     * Binds a unix domain socket at a path, the loopback's IPC form. A path already bound is
     * EADDRINUSE, and one longer than the platform's `sockaddr_un.sun_path` is EINVAL, both as the
     * kernel answers them. The binding lives in the hub alone: whether a file appears at the path is
     * the filesystem's business, and this hub holds no inode of its own.
     */
    private listenUnix(request: ListenRequest, path: string): ListenResult {
        if (path.length > UNIX_PATH_MAX) {
            throw new VirtualNetworkError('EINVAL', `invalid argument ${path}`);
        }
        if (this.unixSockets.has(path)) {
            throw new VirtualNetworkError('EADDRINUSE', `address already in use ${path}`);
        }
        const id = this.nextId++;
        const listener: Listener = {
            id,
            ownerPid: request.ownerPid,
            protocol: request.protocol,
            family: 'IPv4',
            address: path,
            port: 0,
            targetId: request.targetId,
            path,
        };
        this.listeners.set(id, listener);
        this.unixSockets.set(path, listener);
        this.notifyListeners({ kind: 'listen', info: listenerInfo(listener) });
        return { id, address: path, port: 0 };
    }

    /**
     * Closes a listener. The connections it accepted that are not attached yet are destroyed, so their
     * peers get end and close (Node resets a closing listener's backlog instead).
     */
    closeListener(id: number): void {
        const listener = this.listeners.get(id);
        if (listener?.path !== undefined) this.unixSockets.delete(listener.path);
        this.listeners.delete(id);
        for (const connection of [...this.connections.values()]) {
            if (connection.listenerId === id && connection.local.targetId === undefined) this.destroy(connection.id);
        }
        if (listener !== undefined) this.notifyListeners({ kind: 'close', info: listenerInfo(listener) });
    }

    closeUdp(id: number): void {
        const socket = this.udpSockets.get(id);
        this.udpSockets.delete(id);
        if (socket !== undefined) this.notifyListeners({ kind: 'close', info: listenerInfo(socket) });
    }

    /** Opens a loopback TCP connection to a listener; both ends receive their events asynchronously. */
    connect(request: ConnectRequest): ConnectResult {
        const remote = checkedRemote(request.remote);
        const path = unixPathOf(request.address);
        if (path !== undefined) return this.connectUnix(request, path);
        /* An IPv4-mapped IPv6 literal ('::ffff:127.0.0.1') is the loopback under its IPv6 spelling:
           the kernel connects to the IPv4 address it embeds, so that is the peer the hub routes to --
           and isLocal must see it as local, or the dial is refused ENETUNREACH before a listener is
           ever looked for. The socket that dialled keeps the IPv6 text and family it was given. */
        /* A zone (scope) id names which interface a link-local address means, not a different host:
           the kernel dials the address the zone is attached to, and a host's own getpeername reports
           '::1' for a connection made to '::1%lo0'. */
        const named = stripZone(request.address);
        const mapped = v4MappedOf(named);
        const destination = this.hubDestination(mapped ?? named);
        /* A name the guest resolved through DNS arrives with its name, and is dialled by that name whatever address the guest got: the
           gateway resolves it again with its own resolver and judges what it gets, so a name that means "this machine" to the gateway
           (host.docker.internal) is not mistaken for the container's own loopback. Names the container answers itself stay local, and so
           does a name that DNS says is the loopback (lvh.me, 127.0.0.1.nip.io): that is this container's loopback, as it always was. */
        const byName = request.hostname !== undefined && request.hostname !== '' && !this.isLocalName(request.hostname)
            && (!this.isLocal(destination) || this.gatewayNames.has(request.hostname.toLowerCase().replace(/\.$/, '')));
        if (this.uplink !== undefined && this.uplink.available() && (byName || !this.isLocal(destination))) {
            return this.connectExternal(request, destination, byName);
        }
        if (!this.isLocal(destination)) {
            throw new VirtualNetworkError('ENETUNREACH', `connect ENETUNREACH ${destination}:${request.port}`);
        }
        /* The family of a connection is the family it was dialled in: a client that reaches '::1' is an
           IPv6 socket with '::1' as its own address, and the peer it lands on sees '::1' too. */
        const family = hubFamilyOf(destination);
        const localAddress = family === 'IPv6' ? '::1' : '127.0.0.1';
        const listener = this.findEndpoint('tcp', family, destination, request.port);
        /* Port 0 is not a destination, so a connect to it never reaches a listener: the kernel
           refuses it against the address alone (EADDRNOTAVAIL) rather than reporting a peer that
           declined (ECONNREFUSED), which is what Node on a dual-stack host shows for it. */
        if (!listener) {
            throw new VirtualNetworkError(request.port === 0 ? 'EADDRNOTAVAIL' : 'ECONNREFUSED',
                `connect ${request.port === 0 ? 'EADDRNOTAVAIL' : 'ECONNREFUSED'} ${destination}:${request.port}`);
        }
        const localPort = request.localPort || this.allocatePort('tcp', family, localAddress);
        const client: Connection = {
            id: this.nextId++,
            local: { ownerPid: request.ownerPid, address: localAddress, port: localPort, targetId: request.targetId, pending: [] },
            closed: false,
            writeEnded: false,
            connectPending: true,
        };
        const server: Connection = {
            id: this.nextId++,
            local: { ownerPid: listener.ownerPid, address: listener.address, port: listener.port, pending: [] },
            closed: false,
            writeEnded: false,
            listenerId: listener.id,
            offerPending: true,
        };
        client.remote = server;
        server.remote = client;
        this.connections.set(client.id, client);
        this.connections.set(server.id, server);
        // The client's 'connect' is delivered before the server's 'connection', the order Node shows on loopback.
        this.schedule(request.ownerPid, request.targetId, 'connect', { connectionId: client.id }, undefined, () => {
            /* Only a client still there to receive it was ever connected: one destroyed before this
               abandoned the attempt, and its listener must not hear of it. */
            if (this.connections.get(client.id) === client) client.connectPending = false;
        });
        /* A wildcard listener accepts on the address the client dialled, so an IPv6 client is accepted
           on '::1' where an IPv4 one is accepted on 127.0.0.1, as a dual-stack host reports it. The
           IPv6 wildcard '::' is dual-stack, so its IPv4 client is accepted on the v4-mapped
           '::ffff:127.0.0.1' -- that is the address the host's accepted socket reports for the
           connection, on both of its ends. */
        const acceptedAddress = hubWildcard(listener.address)
            ? (listener.family === 'IPv6' && family === 'IPv4' ? '::ffff:' + localAddress : localAddress)
            : listener.address;
        this.offer(server, listener, {
            connectionId: server.id,
            localAddress: displayAddress(acceptedAddress),
            localPort: listener.port,
            remoteAddress: remote === undefined ? displayAddress(acceptedAddress) : remote.address,
            remotePort: remote === undefined ? localPort : remote.port,
        });
        return {
            id: client.id,
            /* The mapped spelling is what the client's own socket reports for itself, and for the peer
               it reached: Node's remoteAddress is the address that was dialled, so a socket that
               dialled '::ffff:127.0.0.1' reports it at both of its ends -- its own local address and
               the remote one -- not the plain IPv4 address the hub routed the dial to. It is reported
               in the canonical dotted spelling, so a dial of the short '::ffff:7f00:1' names
               '::ffff:127.0.0.1', which is what a host's own getpeername renders for it -- and a dial
               of the mapped wildcard '::ffff:0.0.0.0', which the kernel routes to the loopback, is
               reported as '::ffff:127.0.0.1' for the same reason. */
            localAddress: mapped === null ? localAddress : '::ffff:' + destination,
            localPort,
            remoteAddress: mapped === null ? displayAddress(destination) : '::ffff:' + destination,
            remotePort: request.port,
        };
    }

    /**
     * Opens a connection through the uplink: the gateway dials the destination and carries what the guest writes. It answers at once,
     * like a loopback connect, and reports the rest as events because the gateway's answer takes a round trip: 'connect' (with the
     * real addresses) when the destination is reached, 'failure' when it never was, 'reset' when it broke afterwards.
     */
    private connectExternal(request: ConnectRequest, destination: string, byName: boolean): ConnectResult {
        const uplink = this.uplink as Uplink;
        const host = byName ? (request.hostname as string) : displayAddress(destination);
        const family = byName ? 0 : hubFamilyOf(destination) === 'IPv6' ? 6 : 4;
        const localPort = request.localPort || this.allocatePort('tcp', 'IPv4', '');
        const owner = request.ownerPid;
        const targetId = request.targetId;
        const id = this.nextId++;
        const client: Connection = {
            id,
            local: { ownerPid: owner, address: '0.0.0.0', port: localPort, targetId, pending: [] },
            closed: false,
            writeEnded: false,
            connectPending: true,
        };
        this.connections.set(id, client);
        const link: Partial<ExternalLink> = { host, port: request.port, connected: false, endDelivered: false, failed: false, paused: false, held: [], waiting: false };
        /* Everything the gateway tells the guest goes through here, so a guest that asked to pause hears it in order, later. */
        const tell = (name: string, payload?: unknown, bytes?: Uint8Array, endpoint?: Endpoint): void => {
            if (link.paused || (link.held as unknown[]).length > 0) {
                (link.held as ExternalLink['held']).push({ name, payload, bytes, endpoint });
                return;
            }
            this.schedule(owner, targetId, name, payload, endpoint, bytes !== undefined ? () => stream.consumed(bytes.length) : undefined, bytes);
        };
        const stream: UplinkStream = uplink.connect(host, request.port, family, {
            onConnected: (info) => {
                if (client.closed) return;
                link.connected = true;
                this.schedule(owner, targetId, 'connect', {
                    connectionId: id,
                    localAddress: info.localAddress,
                    localPort: info.localPort,
                    remoteAddress: info.remoteAddress,
                    remotePort: info.remotePort,
                }, undefined, () => {
                    if (this.connections.get(id) === client) client.connectPending = false;
                });
            },
            onData: (bytes) => {
                if (client.closed) return;
                /* The gateway may send more once these bytes are in the guest's hands, not before (see `tell`). */
                tell('data', undefined, bytes);
            },
            onDrain: () => {
                if (client.closed || !link.waiting) return;
                link.waiting = false;
                this.schedule(owner, targetId, 'drain', undefined);
            },
            onEnd: () => {
                if (client.closed || link.endDelivered) return;
                link.endDelivered = true;
                tell('end');
            },
            onClose: (error) => {
                if (client.closed) return;
                client.closed = true;
                if (error !== undefined) {
                    if (link.connected) tell('reset', { code: error.code, errno: UPLINK_ERRNO[error.code] });
                    else tell('failure', {
                        code: error.code,
                        errno: UPLINK_ERRNO[error.code],
                        syscall: error.code === 'ENOTFOUND' ? 'getaddrinfo' : 'connect',
                        address: host,
                        port: request.port,
                        detail: error.message,
                    });
                } else if (!link.endDelivered) {
                    link.endDelivered = true;
                    tell('end');
                }
                tell('close', undefined, undefined, client.local);
                /* events held for a paused guest (the tail of a download, the end, the close) are delivered on resume, which needs the connection */
                if (!link.paused && (link.held as unknown[]).length === 0) this.connections.delete(id);
            },
        });
        link.stream = stream;
        client.external = link as ExternalLink;
        return {
            id,
            localAddress: '0.0.0.0',
            localPort,
            remoteAddress: displayAddress(destination),
            remotePort: request.port,
        };
    }

    /** Fails an uplink connection the guest can no longer keep (its writes outran the gateway by too much). */
    private failExternal(connection: Connection, code: string, detail: string): void {
        const link = connection.external;
        if (link === undefined || connection.closed) return;
        connection.closed = true;
        this.connections.delete(connection.id);
        link.stream.destroy();
        const owner = connection.local.ownerPid;
        const targetId = connection.local.targetId;
        if (link.connected) this.schedule(owner, targetId, 'reset', { code, errno: UPLINK_ERRNO[code] });
        else this.schedule(owner, targetId, 'failure', { code, errno: UPLINK_ERRNO[code], syscall: 'connect', address: link.host, port: link.port, detail });
        this.schedule(owner, targetId, 'close', undefined, connection.local);
    }

    /**
     * Opens a connection to a unix domain socket. A path nothing is bound at is ENOENT -- the kernel's
     * own answer for a connect to a path that is not there, which is how Node reports it -- and the
     * connection carries no addresses at either of its ends, since a unix socket has none.
     */
    private connectUnix(request: ConnectRequest, path: string): ConnectResult {
        const listener = this.unixSockets.get(path);
        if (!listener) {
            throw new VirtualNetworkError('ENOENT', `connect ENOENT ${path}`);
        }
        const client: Connection = {
            id: this.nextId++,
            local: { ownerPid: request.ownerPid, address: '', port: 0, targetId: request.targetId, pending: [] },
            closed: false,
            writeEnded: false,
            connectPending: true,
            path,
        };
        const server: Connection = {
            id: this.nextId++,
            local: { ownerPid: listener.ownerPid, address: '', port: 0, pending: [] },
            closed: false,
            writeEnded: false,
            listenerId: listener.id,
            offerPending: true,
            path,
        };
        client.remote = server;
        server.remote = client;
        this.connections.set(client.id, client);
        this.connections.set(server.id, server);
        this.schedule(request.ownerPid, request.targetId, 'connect', { connectionId: client.id }, undefined, () => {
            if (this.connections.get(client.id) === client) client.connectPending = false;
        });
        this.offer(server, listener, { connectionId: server.id, path });
        return { id: client.id };
    }

    /**
     * Binds a server-side connection to the guest target that will receive its events.
     *
     * Returns false when there is no such connection. That is the host's case: a host that kept only
     * the id of its 'connection' payload lets the connection be released, and one closed since then is
     * removed with whatever its peer had queued for it, so the data a late attach would have delivered
     * is gone. Reporting it is the difference between that and losing the bytes without a word.
     */
    attach(connectionId: number, targetId: number): boolean {
        const connection = this.connections.get(connectionId);
        if (!connection) return false;
        connection.local.targetId = targetId;
        const queued = connection.local.pending.splice(0);
        for (const event of queued) {
            this.schedule(connection.local.ownerPid, targetId, event.name, event.payload, undefined, undefined, event.bytes);
        }
        // A side closed before it was attached was kept only to deliver its queued end and close.
        if (connection.closed) this.connections.delete(connection.id);
        return true;
    }

    /**
     * Writes bytes to the peer of a connection. The bytes are held, not copied: the caller must not
     * reuse the buffer. False once the connection is gone or this side ended it.
     */
    write(connectionId: number, data: Uint8Array): boolean | 'wait' {
        const connection = this.connections.get(connectionId);
        if (connection?.external !== undefined) {
            if (connection.closed || connection.writeEnded) return false;
            connection.external.stream.write(data);
            if (connection.external.stream.queued > UPLINK_QUEUE_LIMIT) {
                this.failExternal(connection, 'ENOBUFS', `more than ${UPLINK_QUEUE_LIMIT >> 20} MiB written to ${connection.external.host}:${connection.external.port} that the gateway has not taken yet`);
                return false;
            }
            /* Bytes are waiting for credit: the writer holds its write callback until 'drain', as a full kernel buffer would hold it, so a
               callback (and 'finish' after end()) means the bytes are on their way, not that they were put in a queue that exit would drop. */
            if (connection.external.stream.queued > 0) {
                connection.external.waiting = true;
                return 'wait';
            }
            return true;
        }
        if (!connection || connection.closed || connection.writeEnded || !connection.remote) return false;
        this.emitToPeer(connection, 'data', undefined, data);
        return true;
    }

    /**
     * The guest's receive queue is full: stop delivering what the gateway sends until it resumes, and stop crediting the gateway
     * for it, so the gateway's window is what bounds the memory. False for a connection the hub cannot hold back (a loopback one).
     */
    pause(connectionId: number): boolean {
        const link = this.connections.get(connectionId)?.external;
        if (link === undefined) return false;
        link.paused = true;
        return true;
    }

    resume(connectionId: number): boolean {
        const connection = this.connections.get(connectionId);
        const link = connection?.external;
        if (connection === undefined || link === undefined) return false;
        link.paused = false;
        const owner = connection.local.ownerPid;
        const targetId = connection.local.targetId;
        for (const event of link.held.splice(0)) {
            const bytes = event.bytes;
            this.schedule(owner, targetId, event.name, event.payload, event.endpoint, bytes !== undefined ? () => link.stream.consumed(bytes.length) : undefined, bytes);
        }
        if (connection.closed) this.connections.delete(connection.id);
        return true;
    }

    /** Half-close: the peer receives 'end'. The connection is removed when either side destroys it. */
    end(connectionId: number): void {
        const connection = this.connections.get(connectionId);
        if (!connection || connection.closed || connection.writeEnded) return;
        connection.writeEnded = true;
        if (connection.external !== undefined) {
            connection.external.stream.end();
            return;
        }
        this.emitToPeer(connection, 'end', undefined);
    }

    /**
     * Closes this end. What the peer hears depends on how this side went. A close that still held
     * unread data is the reset Node sends, so the peer gets 'reset' (an ECONNRESET error) and
     * 'close' with no EOF at all: no half-open state survives a reset. Any other close is a FIN,
     * and a FIN leaves the peer's own socket open, as a host's is left by its peer's close: that
     * side is half-open and may still write. It hears 'end', and then 'gone' -- that its peer's
     * socket is really gone, so the write it makes now is the one that draws a RST back and every
     * write after it is refused with EPIPE. Only a peer that has already ended its own half is
     * finished by this FIN, and so closed. A peer that may still be attached (its 'connection'
     * event is not delivered yet, or it is claimable) keeps its record, with those events queued,
     * for that attach; its owner can still destroy it, which only removes it.
     */
    destroy(connectionId: number, options?: { unread?: boolean }): void {
        const connection = this.connections.get(connectionId);
        if (!connection) return;
        this.connections.delete(connection.id);
        if (connection.closed) return;
        connection.closed = true;
        if (connection.external !== undefined) {
            /* The gateway closes its socket (a reset when the guest still held unread data, as on a loopback connection). */
            connection.external.stream.destroy(options?.unread === true);
            this.schedule(connection.local.ownerPid, connection.local.targetId, 'close', undefined, connection.local);
            return;
        }
        const peer = connection.remote;
        if (peer && !peer.closed) {
            if (options?.unread) {
                this.emitToPeer(connection, 'reset', { code: 'ECONNRESET' });
            } else if (!connection.writeEnded) {
                this.emitToPeer(connection, 'end', undefined);
            }
            if (options?.unread || peer.writeEnded) {
                peer.closed = true;
                if (peer.local.targetId !== undefined || !(peer.offerPending || peer.claimable)) this.connections.delete(peer.id);
                this.schedule(peer.local.ownerPid, peer.local.targetId, 'close', undefined, peer.local);
            } else {
                /* The peer stays half-open, so its record stays too: it can still write, and only
                   its own end or its own destroy finishes it. */
                this.emitToPeer(connection, 'gone', undefined);
            }
        }
        this.schedule(connection.local.ownerPid, connection.local.targetId, 'close', undefined, connection.local);
    }

    /** Binds a UDP socket to an address and port (port 0 allocates an ephemeral port). */
    bindUdp(request: ListenRequest): ListenResult {
        return this.listen({ ...request, protocol: 'udp' });
    }

    /**
     * Sends a datagram to a bound UDP socket of the same family. Undeliverable datagrams are
     * dropped, as UDP does; the return value says whether a receiver existed.
     */
    sendUdp(options: { socketId: number; address: string; port: number; data: Uint8Array }): boolean {
        const socket = this.udpSockets.get(options.socketId);
        if (!socket) return false;
        /* A datagram addressed to the IPv4-mapped loopback ('::ffff:127.0.0.1') is an IPv4 datagram
           whatever family of socket sent it: the kernel routes it to the address it embeds and picks
           a source in that family, so that is the peer the hub looks for and the address the sender
           is named by at the other end -- where the receiver's own family decides how it is written,
           a udp6 socket on '::' seeing '::ffff:127.0.0.1' and an IPv4 one seeing '127.0.0.1'. */
        /* A datagram is addressed in the socket's own family and no other: a udp4 socket sending to
           '::ffff:127.0.0.1' or '::' is the host's EINVAL, as a udp6 one sending to '0.0.0.0' is --
           uv_udp_send reads the destination in the family the socket was opened in. The mapped
           '::ffff:127.0.0.1' is IPv6 text, so a udp6 socket may send to it. */
        const raw = options.address;
        if ((socket.family === 'IPv4' && raw.includes(':')) || (socket.family === 'IPv6' && V4_DOTTED.test(raw))) {
            throw new VirtualNetworkError('EINVAL', `send EINVAL ${raw}:${options.port}`);
        }
        /* The unspecified address is not a destination: the kernel has no route to it, which is the
           EHOSTUNREACH Node reports from uv_udp_send. It is measured on both families -- '0.0.0.0'
           for a udp4 socket, '::' and the mapped '::ffff:0.0.0.0' for a udp6 one -- where this hub
           used to read it as the local host and deliver the datagram. */
        if (raw === '0.0.0.0' || raw === '::' || mappedWildcard(raw)) {
            throw new VirtualNetworkError('EHOSTUNREACH', `send EHOSTUNREACH ${raw}:${options.port}`);
        }
        const mapped = v4MappedOf(options.address);
        /* A udp6 socket bound to one address of its own has no route to an IPv4 destination: the
           kernel refuses the send rather than picking a source the socket does not have, which is
           the EADDRNOTAVAIL Node reports from uv_udp_send. */
        if (mapped !== null && socket.family === 'IPv6' && socket.address !== '' && mappedLoopback(socket.address) === null) {
            throw new VirtualNetworkError('EADDRNOTAVAIL', `send EADDRNOTAVAIL ${options.address}:${options.port}`);
        }
        const destination = this.hubDestination(mapped ?? options.address);
        if (!this.isLocal(destination)) return false;
        const family: VirtualFamily = mapped === null ? hubFamilyOf(destination) : 'IPv4';
        const receiver = this.findEndpoint('udp', family, destination, options.port);
        if (!receiver) return false;
        const source = mapped !== null ? '::ffff:' + mapped
            : (socket.family === 'IPv6' ? '::1' : '127.0.0.1');
        this.schedule(receiver.ownerPid, receiver.targetId, 'message', {
            address: udpPeerAddress(receiver, source),
            port: socket.port,
        }, undefined, undefined, options.data);
        return true;
    }

    /** Owner pid of a listener, UDP socket or connection; undefined once it is gone. */
    ownerOfListener(id: number): number | undefined {
        return this.listeners.get(id)?.ownerPid;
    }

    ownerOfUdp(id: number): number | undefined {
        return this.udpSockets.get(id)?.ownerPid;
    }

    ownerOfConnection(id: number): number | undefined {
        return this.connections.get(id)?.local.ownerPid;
    }

    /** Tears down everything a process owns (call when it exits): listeners, UDP sockets and connections. */
    releaseOwner(pid: number): void {
        const infos: ListenerInfo[] = [];
        for (const listener of [...this.listeners.values()]) {
            if (listener.ownerPid !== pid) continue;
            if (listener.path !== undefined) this.unixSockets.delete(listener.path);
            this.listeners.delete(listener.id);
            infos.push(listenerInfo(listener));
        }
        for (const socket of [...this.udpSockets.values()]) {
            if (socket.ownerPid !== pid) continue;
            this.udpSockets.delete(socket.id);
            infos.push(listenerInfo(socket));
        }
        for (const connection of [...this.connections.values()]) {
            if (connection.local.ownerPid === pid) this.destroy(connection.id);
        }
        /* One pid-scoped event even with no bindings left, so an observer can drop its own state. */
        this.notifyListeners({ kind: 'release', ownerPid: pid, infos });
    }

    /** Resolves an endpoint's pid to its sink (or the host sink for HOST_PID). */
    /**
     * The hub as `ifconfig` reads it: the bindings, the connections and the names it holds at this
     * instant, in the order it took them. Nothing here is counted, averaged or remembered -- these
     * are the tables themselves, so a number read from this is a number the hub really holds.
     */
    hubState(): HubState {
        const addresses = new Set<string>();
        const bindings = [...this.listeners.values(), ...this.udpSockets.values()].sort((a, b) => a.id - b.id);
        const listeners = bindings.map((entry) => {
            const address = displayAddress(entry.address);
            addresses.add(address);
            return { protocol: entry.protocol, address, port: entry.port };
        });
        const connections = [...this.connections.values()]
            .filter((connection) => (connection.remote !== undefined || connection.external !== undefined) && !connection.closed)
            .sort((a, b) => a.id - b.id)
            .map((connection) => {
                if (connection.external !== undefined) {
                    addresses.add(displayAddress(connection.local.address));
                    return { local: endpointText(connection.local), remote: `${connection.external.host}:${connection.external.port}` };
                }
                const peer = connection.remote as Connection;
                /* A unix connection is named by its path at both ends: it has no addresses to print. */
                if (connection.path !== undefined) return { local: connection.path, remote: connection.path };
                addresses.add(displayAddress(connection.local.address));
                addresses.add(displayAddress(peer.local.address));
                return { local: endpointText(connection.local), remote: endpointText(peer.local) };
            });
        const hosts = [...this.hosts.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([name, address]) => ({ name, address }));
        return { addresses: [...addresses].sort(), listeners, connections, hosts };
    }

    private sinkOf(pid: number): VirtualSink | undefined {
        return pid === HOST_PID ? this.hostSink : this.deps.sinkFor(pid);
    }

    private emitToPeer(connection: Connection, name: string, payload: unknown, bytes?: Uint8Array): void {
        const peer = connection.remote;
        if (!peer) return;
        if (peer.local.targetId === undefined) {
            peer.local.pending.push({ name, payload, bytes });
            return;
        }
        this.schedule(peer.local.ownerPid, peer.local.targetId, name, payload, undefined, undefined, bytes);
    }

    private schedule(pid: number, targetId: number | undefined, name: string, payload: unknown, endpoint?: Endpoint, onDelivered?: () => void, bytes?: Uint8Array): void {
        if (targetId === undefined) {
            if (endpoint) endpoint.pending.push({ name, payload, bytes });
            return;
        }
        setTimeout(() => {
            onDelivered?.();
            const sink = this.sinkOf(pid);
            if (bytes !== undefined && sink?.deliverBytes) sink.deliverBytes(targetId, name, bytes, payload);
            else sink?.deliver(targetId, name, payload);
        }, 0);
    }

    /**
     * Delivers 'connection' for a server-side connection. One removed before then (its listener closed,
     * its owner exited) is not announced. A guest attaches during that delivery or not at all, so a
     * guest-owned one still unattached and already closed afterwards is removed. The host may attach
     * later, as a Node server may resume a paused socket: a host-owned one stays claimable, its events
     * queued, until the host drops the event's payload.
     */
    private offer(server: Connection, listener: Listener, payload: object): void {
        setTimeout(() => {
            if (this.connections.get(server.id) !== server) return;
            /* A client that destroyed the connection before its 'connect' was delivered never
               completed it, so Node's listener does not see a socket: drop it unannounced. */
            if (server.closed && server.remote?.connectPending !== false) {
                this.connections.delete(server.id);
                return;
            }
            this.sinkOf(listener.ownerPid)?.deliver(listener.targetId, 'connection', payload);
            server.offerPending = false;
            if (server.local.targetId !== undefined) return;
            if (listener.ownerPid === HOST_PID) {
                server.claimable = true;
                this.unclaimed.register(payload, server.id);
            } else if (server.closed) {
                this.connections.delete(server.id);
            }
        }, 0);
    }

    /**
     * The host no longer holds the 'connection' payload of a claimable connection, so it cannot attach
     * it any more. A closed one is removed with its queued events; an open one stays until either side
     * closes it, like a socket nobody reads.
     */
    private release(id: number): void {
        const connection = this.connections.get(id);
        if (connection === undefined || connection.local.targetId !== undefined) return;
        connection.claimable = false;
        if (connection.closed) this.connections.delete(id);
    }

    /** The bound endpoint that receives traffic for (address, port): exact address first, then wildcard. */
    private findEndpoint(protocol: VirtualProtocol, family: VirtualFamily, address: string, port: number): Listener | undefined {
        const table = protocol === 'tcp' ? this.listeners : this.udpSockets;
        const wanted = hubWildcard(address) ? '' : address;
        let wildcard: Listener | undefined;
        for (const candidate of table.values()) {
            if (candidate.port !== port) continue;
            /* A unix binding is not an internet endpoint: it is reached by path, never by port. */
            if (candidate.path !== undefined) continue;
            const bound = hubWildcard(candidate.address) ? '' : candidate.address;
            if (protocol === 'udp') {
                if (candidate.family !== family && !udpTakes(candidate, family)) continue;
                /* The mapped wildcard answers IPv4 datagrams alone: a udp6 datagram to '::1' has no
                   more route to it than an IPv6 client has to its listener. */
                if (mappedWildcard(candidate.address) && family === 'IPv6') continue;
            } else if (bound === '' && !wildcardTakes(candidate, family)) {
                continue;
            }
            /* A udp6 socket bound to the mapped loopback is reached by the address it embeds, as
               well as by its own IPv6 spelling. */
            if (bound === wanted || mappedLoopback(candidate.address) === address) return candidate;
            if (bound === '') wildcard = candidate;
        }
        return wildcard;
    }

    /** True when a new binding on (address, port) overlaps an existing one; a wildcard overlaps everything. */
    private conflicts(protocol: VirtualProtocol, family: VirtualFamily, address: string, port: number): boolean {
        const table = protocol === 'tcp' ? this.listeners : this.udpSockets;
        const mine = hubWildcard(address) ? '' : address;
        for (const other of table.values()) {
            if (other.port !== port) continue;
            if (other.path !== undefined) continue;
            const theirs = hubWildcard(other.address) ? '' : other.address;
            if (protocol === 'udp') {
                if (other.family !== family) continue;
                if (theirs === mine || theirs === '' || mine === '') return true;
            } else if (theirs === mine) {
                /* TCP: an exact duplicate conflicts; a wildcard and a specific address coexist (macOS,
                   verified against Node 24). So do the two wildcards, when the IPv6 one is bound
                   second: this host binds '::' on a port whose '0.0.0.0' is already taken and refuses
                   the same pair in the other order, where folding both wildcards to '' refused both. */
                if (mine === '' && !mappedWildcard(address) && other.family === 'IPv4' && family === 'IPv6') continue;
                /* The mapped wildcard is the wildcard bound second over '::' -- this host binds the
                   pair in that order and refuses it in the other -- but it still overlaps '0.0.0.0',
                   in either order, because it is the same IPv4 wildcard under its IPv6 spelling. */
                if (mine === '' && mappedWildcard(address) && other.family === 'IPv6') continue;
                return true;
            }
        }
        return false;
    }

    private allocatePort(protocol: VirtualProtocol, family: VirtualFamily, address: string): number {
        for (let attempt = 0; attempt < 16384; attempt++) {
            const port = this.nextEphemeralPort++;
            if (this.nextEphemeralPort > 65535) this.nextEphemeralPort = 49152;
            if (!this.conflicts(protocol, family, address, port)) return port;
        }
        throw new VirtualNetworkError('EADDRINUSE', 'no free ephemeral ports');
    }

    /** True for the wildcard, loopback (both families), and any address registered in the name table. */
    private isLocal(address: string): boolean {
        if (address === '' || address === '127.0.0.1' || address === '::1' || address.startsWith('127.')) return true;
        if (mappedWildcard(address)) return true;
        for (const registered of this.hosts.values()) {
            if (this.hubAddress(registered) === address) return true;
        }
        return false;
    }

    /** Normalises a bind address: names go through the name table, wildcards become '', and each
        loopback keeps its own family -- '::1' stays '::1', the rest of the loopback folds to 127.0.0.1. */
    private hubAddress(address: string | undefined): string {
        if (address === undefined) return '';
        const key = address.toLowerCase();
        if (WILDCARD_ADDRESSES.has(key)) return '';
        const mapped = (this.hosts.get(key) ?? address).toLowerCase();
        if (WILDCARD_ADDRESSES.has(mapped)) return '';
        /* 'localhost' resolves to this host's IPv6 loopback, which is what Node 24.15's own lookup
           reports for the name here, so a server told to bind it binds ::1 and a client dialling it
           reaches ::1 -- the IPv4 loopback named outright keeps its own family. */
        if (mapped === '::1' || mapped === 'localhost') return '::1';
        if (LOOPBACK_NAMES.has(mapped)) return '127.0.0.1';
        return mapped;
    }

    /** Destination for connect and send: the wildcard means the local host. */
    private hubDestination(address: string | undefined): string {
        const resolved = this.hubAddress(address);
        return resolved === '' ? '127.0.0.1' : resolved;
    }
}

/** True when the address is a wildcard binding: '' (either spelling of it), or the IPv4-mapped IPv6
    wildcard '::ffff:0.0.0.0', which host Node 24.15 binds, reports as '::'/IPv6, and reaches exactly
    as far as '0.0.0.0' does -- an IPv4 client, accepted as '::ffff:<v4>', and no IPv6 one at all. */
function hubWildcard(address: string | undefined): boolean {
    return address === undefined || address === '' || mappedWildcard(address);
}

/** True for '::ffff:0.0.0.0' (and its hex spelling '::ffff:0:0'), the IPv4 wildcard written as an
    IPv6 literal. */
function mappedWildcard(address: string | undefined): boolean {
    return typeof address === 'string' && v4MappedOf(address) === '0.0.0.0';
}

/**
 * Cuts the zone (scope) id off an IPv6 literal ('::1%lo0' -> '::1'). The zone says which interface
 * the address belongs to; the address itself is what a connection is made to and reported for.
 */
function stripZone(address: string | undefined): string | undefined {
    if (typeof address !== 'string') return address;
    const at = address.indexOf('%');
    return at === -1 ? address : address.slice(0, at);
}

/**
 * The IPv4 address an IPv4-mapped IPv6 literal names ('::ffff:127.0.0.1' -> '127.0.0.1'), or null for
 * any other text. Dialling one is how an IPv6 socket reaches an IPv4 peer, and the host's kernel
 * answers it: the mapped loopback connects to a listener on either wildcard, and to one on 127.0.0.1.
 */
function v4MappedOf(address: string | undefined): string | null {
    if (typeof address !== 'string') return null;
    const dotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
    if (dotted !== null) return dotted[1].split('.').every((part) => Number(part) <= 255) ? dotted[1] : null;
    /* The same address spelled as its last two hex groups -- '::ffff:7f00:1' is 127.0.0.1 -- is a
       literal a host kernel parses just as readily, and one it reports back in the dotted spelling:
       a socket that dialled the short form names '::ffff:127.0.0.1' at both of its own ends. */
    const groups = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(address);
    if (groups === null) return null;
    const high = parseInt(groups[1], 16);
    const low = parseInt(groups[2], 16);
    return `${(high >> 8) & 255}.${high & 255}.${(low >> 8) & 255}.${low & 255}`;
}

/**
 * The IPv4 address a local IPv4-mapped IPv6 literal names ('::ffff:127.0.0.1' -> '127.0.0.1'), or
 * null for any other text -- a mapped literal holding an address that is not the loopback is not
 * one this container can bind or reach.
 */
function mappedLoopback(address: string | undefined): string | null {
    const mapped = v4MappedOf(address);
    if (mapped === null) return null;
    return mapped === '127.0.0.1' || mapped.startsWith('127.') ? mapped : null;
}

/**
 * True when a UDP socket bound in one family receives a datagram of the other: a udp6 socket on the
 * wildcard is dual-stack and takes an IPv4 datagram, and one bound to the v4-mapped loopback is an
 * IPv4 socket under its IPv6 spelling, so it takes one too. The converse is not true -- an IPv4
 * socket has no IPv6 address to answer on, and a udp6 socket bound to a specific address ('::1')
 * has no route to an IPv4 destination.
 */
function udpTakes(candidate: Listener, family: VirtualFamily): boolean {
    return family === 'IPv4' && candidate.family === 'IPv6'
        && (hubWildcard(candidate.address) || mappedLoopback(candidate.address) !== null);
}

/**
 * The address a receiver names for the socket that sent a datagram, written in the family the
 * receiver is bound in: a udp6 socket on the wildcard sees an IPv4 peer as '::ffff:127.0.0.1',
 * where an IPv4 socket -- or a udp6 one bound to the mapped loopback -- sees it as '127.0.0.1'.
 * That is the address and the family host Node reports in the `rinfo` of a datagram it receives.
 */
function udpPeerAddress(receiver: Listener, source: string): string {
    /* A receiver bound to the mapped wildcard names an IPv4 peer in its own family, as one bound to
       0.0.0.0 does: host Node 24.15 reports '127.0.0.1'/IPv4 there, where a udp6 socket on '::'
       reports the mapped '::ffff:127.0.0.1'/IPv6. */
    const asIPv4 = receiver.family === 'IPv4' || mappedLoopback(receiver.address) !== null || mappedWildcard(receiver.address);
    const embedded = v4MappedOf(source);
    if (asIPv4) return embedded ?? source;
    return embedded !== null || source.includes(':') ? source : '::ffff:' + source;
}

/**
 * The unix domain socket path an address names, or undefined for an internet address. Node's rule is
 * isPipeName: a string that is not a number it can read as a port is a pipe path, separator or not,
 * so 'x.sock', 'localhost' and 'abc' each name a socket in the working directory, which is what host
 * Node 24.15 binds for them -- demanding a '/' here left them to be read as ports and refused
 * ERR_SOCKET_BAD_PORT. An internet address is the one exception this hub has to make, and it is
 * because a path and a name arrive in the same field: '::1' or '127.0.0.1' has to stay the address a
 * bind of that name asks for, rather than a file called '::1'. It is read before the address is
 * folded or lower-cased, because a path is case-sensitive where an address is not.
 */
function unixPathOf(address: string | undefined): string | undefined {
    if (typeof address !== 'string' || address === '') return undefined;
    if (address.includes(':') || /^\d{1,3}(\.\d{1,3}){3}$/.test(address)) return undefined;
    const asNumber = Number(address);
    if (!Number.isNaN(asNumber) && asNumber >= 0) return undefined;
    return address;
}

function displayAddress(address: string): string {
    return address === '' ? '0.0.0.0' : address;
}

/**
 * True when a TCP wildcard binding takes a connection of this family: '::' is dual-stack and takes an
 * IPv4 client as well as an IPv6 one, where '0.0.0.0' takes no IPv6 client -- a host binds the IPv6
 * wildcard without IPV6_V6ONLY, and the IPv4 wildcard has no IPv6 address to answer on.
 */
function wildcardTakes(candidate: Listener, family: VirtualFamily): boolean {
    /* The mapped wildcard takes no IPv6 client at all: host Node 24.15 refuses ::1 and :: with
       ECONNREFUSED against a listener on '::ffff:0.0.0.0', where '::' takes both. */
    if (mappedWildcard(candidate.address)) return family === 'IPv4';
    return candidate.family === family || (candidate.family === 'IPv6' && family === 'IPv4');
}

/** The family an address belongs to. The wildcard is IPv4 (it is the address displayed as 0.0.0.0);
    every other IPv6 text, the loopback '::1' included, is IPv6. */
function hubFamilyOf(address: string): VirtualFamily {
    return address.includes(':') ? 'IPv6' : 'IPv4';
}
