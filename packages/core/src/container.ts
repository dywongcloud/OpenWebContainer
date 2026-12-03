import { ChildProcessPayload, ChildProcessResult, Process, ProcessEvent, ProcessExecutor, ProcessInfo, ProcessRegistry, ProcessState, ProcessTree, SpawnChildEventData } from "./process";
import { VirtualFileSystem } from "./filesystem/virtual-fs";
import { ProcessManager } from "./process/manager";
import { NodeProcessExecutor } from "./process/executors/node";
import { ShellProcessExecutor } from "./process/executors/shell";
import { NpmProcessExecutor } from "./process/executors/npm/executor";
import { NodeProcess } from "./process/executors/node/process";
import { RuntimeServices } from "./process/executors/node/runtime/services";
import type { GatewayFetchConfig } from "./process/executors/node/runtime/services";
import { VirtualNetwork } from "./network/virtual/hub";
import { registerHostTarget, openHostConnection, watchHostListeners } from "./network/virtual/host-http";
import type { HostTarget, HostTargetHandlers } from "./network/virtual/host-http";
import { IFileSystem } from "./filesystem";
import { ZenFSCore } from "./filesystem/zenfs-core";
import { NetworkManager } from "./network/manager";
import { ServerType, VirtualServer } from "./network/types";
import { NetworkStats } from "./network/types";
import { HostRequest } from "process/executors/node/modules/network-module";
import { setProcessHost } from "./shell/commands/procinfo";
import { CONTAINER_WORKDIR, NODE_BINARY } from "./process/executors/default-env";
import { GatewayClient } from "./network/uplink/client";
import type { Uplink, UplinkConfig, UplinkExposure, UplinkExposureHandlers, UplinkInbound, UplinkStream } from "./network/uplink/types";
import type { Exposed } from "./network/uplink/protocol";


interface ProcessEventData {
    stdout?: string;
    stderr?: string;
    error?: Error;
    pid?: number;
    exitCode?: number;
}

/** A gateway WebSocket option; `gatewayFetchUrl` is the optional buffered POST fetch endpoint. */
export interface ContainerUplinkConfig extends UplinkConfig {
    gatewayFetchUrl?: string;
}

/** One explicit runtime gateway configuration. Every field is passed by value, never echoed from a URL. */
export interface ContainerGatewayConfig {
    uplink: ContainerUplinkConfig | null;
    gatewayFetch: GatewayFetchConfig | null;
}

/** The token alphabet the gateway accepts as a WebSocket subprotocol; it also rules out header injection. */
const BEARER_TOKEN_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{22,}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}

/** A total validator: no token, credential, query or fragment can be smuggled into the endpoint. */
function fetchEndpoint(value: unknown): string | null {
    if (typeof value !== 'string' || value === '' || value.length > 2048) return null;
    try {
        const url = new URL(value);
        if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
        if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '' || url.hostname === '') return null;
        return url.href;
    } catch {
        return null;
    }
}

function wsEndpoint(value: unknown): string | null {
    if (typeof value !== 'string' || value === '' || value.length > 2048) return null;
    try {
        const url = new URL(value);
        if (url.protocol !== 'ws:' && url.protocol !== 'wss:') return null;
        if (url.username !== '' || url.password !== '' || url.hash !== '') return null;
        return url.href;
    } catch {
        return null;
    }
}

function positiveInteger(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value > 0 ? value : undefined;
}

/** Total, explicit validation of the uplink half of a gateway configuration. */
export function parseUplinkConfig(value: unknown): ContainerUplinkConfig | null {
    if (!isRecord(value)) return null;
    const url = wsEndpoint(value.url);
    if (url === null || typeof value.token !== 'string' || !BEARER_TOKEN_PATTERN.test(value.token)) return null;
    const config: ContainerUplinkConfig = { url, token: value.token };
    const retryMs = positiveInteger(value.retryMs);
    if (retryMs !== undefined) config.retryMs = retryMs;
    const fetchUrl = fetchEndpoint(value.gatewayFetchUrl);
    if (fetchUrl !== null) config.gatewayFetchUrl = fetchUrl;
    return config;
}

/** Total, explicit validation of the fetch half. Both URL and token come from config, never from guest env. */
export function parseGatewayFetchConfig(value: unknown): GatewayFetchConfig | null {
    if (!isRecord(value)) return null;
    const url = fetchEndpoint(value.gatewayFetchUrl ?? value.fetchUrl);
    const token = value.gatewayFetchToken ?? value.token;
    if (url === null || typeof token !== 'string' || !BEARER_TOKEN_PATTERN.test(token)) return null;
    const config: GatewayFetchConfig = { gatewayFetchUrl: url, gatewayFetchToken: token };
    const maxBytes = positiveInteger(value.gatewayFetchMaxBytes ?? value.maxBytes);
    if (maxBytes !== undefined) config.gatewayFetchMaxBytes = maxBytes;
    const timeoutMs = positiveInteger(value.gatewayFetchTimeoutMs ?? value.timeoutMs);
    if (timeoutMs !== undefined) config.gatewayFetchTimeoutMs = timeoutMs;
    return config;
}

/**
 * Total validation of the whole message payload. A malformed value yields two null halves, which
 * switches the gateway off instead of applying an unvalidated URL or token.
 */
export function parseGatewayConfig(value: unknown): ContainerGatewayConfig | null {
    if (value === null || value === undefined || !isRecord(value)) return null;
    return {
        uplink: parseUplinkConfig(value.uplink),
        gatewayFetch: parseGatewayFetchConfig(value.gatewayFetch)
    };
}

/** The fetch capability is derived from the uplink's own explicit fields when no separate config was given. */
function fetchFromUplink(uplink: ContainerUplinkConfig | null): GatewayFetchConfig | null {
    if (uplink === null || uplink.gatewayFetchUrl === undefined) return null;
    const url = fetchEndpoint(uplink.gatewayFetchUrl);
    if (url === null || !BEARER_TOKEN_PATTERN.test(uplink.token)) return null;
    return { gatewayFetchUrl: url, gatewayFetchToken: uplink.token };
}

/** A host relay for one accepted inbound connection; all of its state is per connection. */
interface InboundRelay {
    stream: UplinkStream | null;
    connectionId: number | null;
    target: HostTarget | null;
    settled: boolean;
    pending: Uint8Array[];
    pendingEnd: boolean;
    /** Total, idempotent termination of this one connection; never throws. */
    finish(reset: boolean): void;
}

/** The gateway reports the real browser peer; only a validated IP literal is passed to the hub. */
function peerOf(value: unknown): { address: string; port: number } | undefined {
    if (!isRecord(value)) return undefined;
    const address = value.address;
    const port = value.port;
    if (typeof address !== 'string' || address.length === 0 || address.length > 64 || address.includes('%')) return undefined;
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) return undefined;
    const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address);
    if (v4 !== null) {
        if (!v4.slice(1).every((part) => (part.length === 1 || part[0] !== '0') && Number(part) <= 255)) return undefined;
        return { address, port };
    }
    if (!address.includes(':') || !/^[0-9a-fA-F:.]+$/.test(address)) return undefined;
    const halves = address.split('::');
    if (halves.length > 2) return undefined;
    const head = halves[0] === '' ? [] : halves[0].split(':');
    const tail = halves.length === 2 && halves[1] !== '' ? halves[1].split(':') : [];
    const groups = head.concat(tail);
    if (groups.length === 0) return halves.length === 2 ? { address, port } : undefined;
    let count = 0;
    for (let index = 0; index < groups.length; index++) {
        const group = groups[index];
        if (group.includes('.')) {
            if (index !== groups.length - 1) return undefined;
            const dotted = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(group);
            if (dotted === null || !dotted.slice(1).every((part) => (part.length === 1 || part[0] !== '0') && Number(part) <= 255)) return undefined;
            count += 2;
        } else {
            if (!/^[0-9a-f]{1,4}$/i.test(group)) return undefined;
            count += 1;
        }
    }
    return (halves.length === 2 ? count < 8 : count === 8) ? { address, port } : undefined;
}

/** A copied, gateway-minted exposure answer. No client value is ever used to build it. */
function copyExposed(value: Exposed): Exposed {
    return {
        id: value.id,
        kind: value.kind,
        targetPort: value.targetPort,
        host: value.host,
        port: value.port,
        url: value.url,
    };
}

interface ExposureEntry {
    key: number;
    info: Exposed | null;
    handle: UplinkExposure | null;
}

export interface ContainerOptions {
    debug?: boolean;
    onServerListen?: (port: number) => void;
    onServerClose?: (port: number) => void;
    /**
     * Milliseconds of guest execution with no host call in it before the guest is stopped as a
     * runaway, with the `vm` timeout error Node reports. 0 leaves a runaway loop unstoppable, which
     * is what hangs a browser tab; the default is 30000.
     */
    guestBudgetMs?: number;
    /**
     * A gateway host that carries the container's TCP connections and name lookups out of the browser (see packages/gateway).
     * Without one, a connect to anything outside the container fails ENETUNREACH, as it always did.
     */
    uplink?: ContainerUplinkConfig | Uplink | null;
    /** Optional explicit gateway fetch proxy configuration for `http.fetch`; null leaves it on the browser path. */
    gatewayFetch?: GatewayFetchConfig | null;
    /** Full snapshot of gateway-minted exposures on every change, never a delta. */
    onExposure?: (exposures: Exposed[]) => void;
}

export interface SpawnOptions {
    cwd?: string;
    env?: Record<string, string>;
    /** The pid the process takes, already taken from the manager; the next pid when it is left out. */
    pid?: number;
    /** Runs synchronously before the process starts, so listeners see every event. */
    beforeStart?: (process: Process) => void;
}

/** How much host time one slice of a paced walk takes before the thread is handed back. */
const PACE_SLICE_MS = 4;

/**
 * Main OpenWebContainer class
 */
export class OpenWebContainer {
    private fileSystem: IFileSystem;
    private processManager: ProcessManager;
    private processRegistry: ProcessRegistry;
    private outputCallbacks: ((output: string) => void)[] = [];
    readonly networkManager: NetworkManager;
    private services: RuntimeServices;
    private readonly network: VirtualNetwork;
    private uplink?: Uplink;
    private debugMode: boolean;
    /** Per-container exposure state, keyed by a local sequence: the gateway-minted id changes on reconnect. */
    private readonly exposures = new Map<number, ExposureEntry>();
    private readonly relays = new Set<InboundRelay>();
    private readonly stopWatchingListeners: () => void;
    private nextExposureKey = 1;
    private disposed = false;
    private readonly onExposure?: (exposures: Exposed[]) => void;
    constructor(options: ContainerOptions = {}) {
        this.debugMode = options.debug || false;
        this.onExposure = options.onExposure;
        this.fileSystem = new ZenFSCore();
        this.processManager = new ProcessManager();
        this.processRegistry = new ProcessRegistry();
        const network = new VirtualNetwork({ sinkFor: (pid) => this.guestSink(pid) });
        this.network = network;
        const uplinkValue = options.uplink ?? null;
        const uplinkOption: ContainerUplinkConfig | null = uplinkValue !== null && !('connect' in uplinkValue)
            ? parseUplinkConfig(uplinkValue)
            : null;
        if (uplinkValue !== null) {
            this.uplink = 'connect' in uplinkValue ? uplinkValue : new GatewayClient(uplinkOption ?? uplinkValue);
            network.setUplink(this.uplink);
        }
        const gatewayFetch = options.gatewayFetch === undefined
            ? fetchFromUplink(uplinkOption)
            : parseGatewayFetchConfig(options.gatewayFetch);
        this.networkManager = new NetworkManager({
            network,
            getProcess: (pid: number) => this.processManager.getProcess(pid),
            onServerListen:(port)=>{
                if (options.onServerListen) {
                    options.onServerListen(port);
                }
            },
            onServerClose:(port)=>{
                if (options.onServerClose) {
                    options.onServerClose(port);
                }
            }
        });

        this.services = {
            network,
            startProcess: (request) => this.spawn(request.executable, request.args, request.parentPid, {
                cwd: request.cwd,
                env: request.env,
                pid: request.pid,
                beforeStart: request.beforeStart
            }),
            sinkFor: (pid) => this.guestSink(pid),
            reservePid: () => this.processManager.getNextPid(),
            guestBudgetMs: options.guestBudgetMs,
            /* Explicit, per-container value: the http.fetch capability reads it from its own context,
               and configureGateway replaces it in place when the gateway token rotates. */
            gatewayFetch: gatewayFetch ?? null
        };

        // Register default process executors
        this.processRegistry.registerExecutor(
            'javascript',
            new NodeProcessExecutor(this.fileSystem, this.networkManager, this.services)
        );
        this.processRegistry.registerExecutor(
            'shell',
            /* the shell's `ifconfig` and anything else that lists the network reads the hub live, at
               the moment the command runs, through this handle */
            new ShellProcessExecutor(this.fileSystem, () => network.hubState())
        );
        this.processRegistry.registerExecutor(
            'npm',
            new NpmProcessExecutor(this.fileSystem)
        );
        this.installProcessHost();
        /* A listener that goes away must take its exposure with it. The observer is per container,
           registered with the hub explicitly, and removed on dispose. */
        this.stopWatchingListeners = watchHostListeners(network, {
            change: (event) => {
                try {
                    if (event.kind === 'listen') return;
                    /* `kind` is 'listen' | 'close' in one union member, so the discriminant alone
                       cannot narrow it: narrow on the payload property instead. */
                    const ports = 'infos' in event
                        ? event.infos.map((info: { port: number }) => info.port)
                        : [event.info.port];
                    for (const port of ports) {
                        for (const entry of [...this.exposures.values()]) {
                            if (entry.info !== null && entry.info.targetPort === port && entry.handle !== null) {
                                void entry.handle.unexpose().then(() => undefined, () => {
                                    this.dropExposure(entry.key);
                                });
                            } else if (entry.info !== null && entry.info.targetPort === port) {
                                this.dropExposure(entry.key);
                            }
                        }
                    }
                } catch {
                    /* A lifecycle observer must never turn a guest bind or close into a failure. */
                }
            },
            fail: () => {
                this.debugLog('a listener observer failed');
            }
        });
        this.debugLog('Container initialized');
    }

    /** Replaces (never merges) the exposure snapshot delivered to the worker. */
    private emitExposures(): void {
        const snapshot: Exposed[] = [];
        for (const entry of this.exposures.values()) {
            if (entry.info !== null) snapshot.push(copyExposed(entry.info));
        }
        if (this.onExposure === undefined) return;
        try {
            this.onExposure(snapshot);
        } catch {
            this.debugLog('an exposure snapshot callback failed');
        }
    }

    private dropExposure(key: number): void {
        if (!this.exposures.delete(key)) return;
        this.emitExposures();
    }

    /** Total, idempotent termination of one host relay. No exception leaves this method. */
    private finishInbound(relay: InboundRelay, reset: boolean): void {
        if (relay.settled) return;
        relay.settled = true;
        relay.pending = [];
        relay.pendingEnd = false;
        this.relays.delete(relay);
        try {
            if (relay.target !== null) relay.target.release();
        } catch {
            /* the target was already released by the host sink */
        }
        try {
            if (relay.connectionId !== null) this.network.destroy(relay.connectionId, { unread: reset });
        } catch {
            /* the hub connection was already destroyed */
        }
        try {
            if (relay.stream !== null) relay.stream.destroy(reset);
        } catch {
            /* the uplink stream was already closed */
        }
    }

    /**
     * Applies a new gateway configuration to this one container. `Uplink.reconfigure` closes the old
     * socket and reconnects with the fresh token, so a gateway restart needs no page reload; the fetch
     * proxy's bearer token is replaced on the same per-container RuntimeServices object at the same
     * time. A null configuration switches both halves off.
     */
    configureGateway(config: ContainerGatewayConfig | null): void {
        if (this.disposed) throw new Error('the container has been disposed');
        const parsed = config === null ? null : parseGatewayConfig(config);
        const uplinkConfig = parsed === null ? null : parsed.uplink;
        const gatewayFetch = parsed === null ? null : (parsed.gatewayFetch ?? fetchFromUplink(uplinkConfig));
        this.services.gatewayFetch = gatewayFetch;
        if (uplinkConfig === null) {
            if (this.uplink !== undefined) {
                this.uplink.close();
                this.uplink = undefined;
                this.network.setUplink(undefined);
            }
            this.clearExposures();
            return;
        }
        const wireConfig: UplinkConfig = { url: uplinkConfig.url, token: uplinkConfig.token };
        if (uplinkConfig.retryMs !== undefined) wireConfig.retryMs = uplinkConfig.retryMs;
        if (this.uplink !== undefined && typeof this.uplink.reconfigure === 'function') {
            this.uplink.reconfigure(wireConfig);
            return;
        }
        if (this.uplink !== undefined) this.uplink.close();
        this.uplink = new GatewayClient(wireConfig);
        this.network.setUplink(this.uplink);
    }

    private clearExposures(): void {
        this.exposures.clear();
        for (const relay of [...this.relays]) this.finishInbound(relay, true);
        this.emitExposures();
    }

    /**
     * Asks the gateway to expose one container port and answers with the gateway's own `Exposed`
     * values. Only `kind` and `targetPort` are sent; bind, port and label are the gateway's to mint.
     */
    async expose(port: number, kind: 'tcp' | 'http'): Promise<Exposed> {
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid exposure port');
        if (kind !== 'tcp' && kind !== 'http') throw new Error('invalid exposure kind');
        if (this.disposed) throw new Error('the container has been disposed');
        const uplink = this.uplink;
        if (uplink === undefined || typeof uplink.expose !== 'function') {
            throw new Error('the container has no gateway that can expose ports');
        }
        const key = this.nextExposureKey++;
        const entry: ExposureEntry = { key, info: null, handle: null };
        this.exposures.set(key, entry);
        const handlers: UplinkExposureHandlers = {
            onInbound: (inbound) => this.acceptInbound(inbound),
            onExposed: (info) => {
                if (this.exposures.get(key) !== entry) return;
                entry.info = copyExposed(info);
                this.emitExposures();
            },
            onClose: () => {
                this.dropExposure(key);
            }
        };
        try {
            const handle = await uplink.expose({ kind, targetPort: port }, handlers);
            if (this.exposures.get(key) !== entry) {
                void handle.unexpose().then(() => undefined, () => undefined);
                throw new Error('the exposure closed before it was established');
            }
            entry.handle = handle;
            if (entry.info === null) {
                entry.info = copyExposed(handle.info);
                this.emitExposures();
            }
            return copyExposed(entry.info);
        } catch (error) {
            this.dropExposure(key);
            throw error;
        }
    }

    /** Defensive copy of the current gateway-minted exposure snapshot. */
    listExposures(): Exposed[] {
        const snapshot: Exposed[] = [];
        for (const entry of this.exposures.values()) {
            if (entry.info !== null) snapshot.push(copyExposed(entry.info));
        }
        return snapshot;
    }

    /**
     * Accepts one gateway-opened connection by opening a HOST_PID loopback connection to the guest
     * listener. The peer, port and id all come from the gateway's own exposure table; pre-accept DATA
     * is buffered and replayed after ACCEPT, and credit is granted only for bytes written into the hub.
     */
    private acceptInbound(inbound: UplinkInbound): void {
        const exposureId = inbound.open.exposure;
        let targetPort: number | null = null;
        for (const entry of this.exposures.values()) {
            if (entry.info !== null && entry.info.id === exposureId) {
                targetPort = entry.info.targetPort;
                break;
            }
        }
        if (targetPort === null || !Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
            inbound.reject();
            return;
        }
        let relay!: InboundRelay;
        const finish = (reset: boolean): void => {
            this.finishInbound(relay, reset);
        };
        relay = {
            stream: null,
            connectionId: null,
            target: null,
            settled: false,
            pending: [],
            pendingEnd: false,
            finish
        };
        this.relays.add(relay);
        const hostHandlers: HostTargetHandlers = {
            event: (name, payload) => {
                if (relay.settled || relay.stream === null) return;
                try {
                    if (name === 'data') {
                        if (payload instanceof Uint8Array) relay.stream.write(payload);
                        return;
                    }
                    if (name === 'end' || name === 'gone') {
                        relay.stream.end();
                        return;
                    }
                    if (name === 'reset' || name === 'failure') {
                        finish(true);
                        return;
                    }
                    if (name === 'close') {
                        finish(false);
                        return;
                    }
                    /* 'connect', 'drain' and 'message' need no action: the hub connection is already
                       open and the uplink stream manages its own credit. */
                } catch {
                    finish(true);
                }
            },
            fail: () => {
                try {
                    finish(true);
                } catch {
                    /* a failed observer must not break the hub's delivery turn */
                }
            }
        };
        try {
            relay.target = registerHostTarget(this.network, hostHandlers);
            relay.connectionId = openHostConnection(this.network, targetPort, relay.target.id, peerOf(inbound.open.peer));
        } catch {
            finish(true);
            inbound.reject();
            return;
        }
        const onData = (bytes: Uint8Array): void => {
            if (relay.settled) return;
            if (relay.stream === null || relay.connectionId === null) {
                relay.pending.push(bytes);
                return;
            }
            try {
                const written = this.network.write(relay.connectionId, bytes);
                if (written === false) {
                    finish(true);
                    return;
                }
                relay.stream.consumed(bytes.length);
            } catch {
                finish(true);
            }
        };
        const onEnd = (): void => {
            if (relay.settled) return;
            if (relay.stream === null || relay.connectionId === null) {
                relay.pendingEnd = true;
                return;
            }
            try {
                this.network.end(relay.connectionId);
            } catch {
                finish(true);
            }
        };
        relay.stream = inbound.accept({
            onData,
            onEnd,
            onClose: (error) => { finish(error !== undefined); }
        });
        for (const bytes of relay.pending) {
            if (relay.settled) break;
            onData(bytes);
        }
        if (relay.pendingEnd && !relay.settled) onEnd();
        relay.pending = [];
        relay.pendingEnd = false;
    }

    /**
     * The shell's process commands (`ps`, `top`, `kill`, `killall`, `pkill`, `watch`, `time`) read
     * the container's one live process table through this host; it is installed once per container
     * and nothing else uses it. `run` is left off: the host has no way to run a command line and
     * wait for it synchronously, so `nice`, `nohup`, `time` and `watch` report that themselves.
     */
    private installProcessHost(): void {
        setProcessHost({
            list: () =>
                this.listProcesses().map((process) => {
                    const info = this.getProcessInfo(process);
                    return {
                        pid: info.pid,
                        ppid: info.ppid ?? 0,
                        command: [info.executablePath, ...info.args].join(' '),
                        state: info.state
                    };
                }),
            signal: (pid, name) => {
                const process = this.getProcess(pid);
                if (!process) return false;
                // There is no job control in the container: every signal this shell can deliver ends
                // the process, and the ones that only stop or continue it have nothing to act on.
                if (!/^(TERM|KILL|INT|HUP|QUIT|USR1|USR2|ALRM|15|9|2|1|3|10|12|14)$/.test(name)) return false;
                void process.terminate();
                return true;
            },
            now: () => Date.now()
        });
    }
    private debugLog(...args: any[]): void {
        if (this.debugMode) {
            console.log('[Container]', ...args);
        }
    }

    /**
     * Network Operations
     */
    async handleHttpRequest(request: HostRequest, port: number): Promise<Response> {
        this.debugLog(`HTTP Request: ${request.method} ${request.url} (Port: ${port})`);
        try {
            const response = await this.networkManager.handleRequest(request, port);
            this.debugLog(`HTTP Response: ${response.status} ${response.statusText}`);
            return response;
        } catch (error) {
            this.debugLog(`HTTP Error:`, error);
            return new Response(
                error instanceof Error ? error.message : 'Internal Server Error',
                { status: 500 }
            );
        }
    }

    registerServer(pid: number, port: number, type: ServerType, options: VirtualServer['options'] = {}): string {
        this.debugLog(`Registering ${type} server on port ${port} for process ${pid}`);
        return this.networkManager.registerServer(pid, port, type, options);
    }

    unregisterServer(port: number, type: ServerType): void {
        this.debugLog(`Unregistering server ${type}:${port}`);
        this.networkManager.unregisterServer(port, type);
    }

    getNetworkStats(): NetworkStats {
        return this.networkManager.getNetworkStats();
    }

    listServers(): VirtualServer[] {
        return this.networkManager.listServers();
    }
    


    /**
     * File system operations
     */
    /**
     * Writes a file. A string is stored as UTF-8 text, the way this always stored it; a Uint8Array
     * (a Buffer is one) is stored as its bytes. The text form is lossy on anything that is not
     * text: binary decoded as UTF-8 comes back with U+FFFD wherever a byte was not valid UTF-8, and
     * encoding it again makes it larger -- a 684897-byte sql-wasm.wasm written this way is read
     * back 765555 bytes long, which WebAssembly rejects because its Type section now runs past the
     * end of the module.
     */
    writeFile(path: string, content: string | Uint8Array): void {
        if (typeof content === 'string') {
            this.fileSystem.writeFile(path, content);
            return;
        }
        this.fileSystem.writeBytes(path, content);
    }

    readFile(path: string): string | undefined {
        return this.fileSystem.readFile(path);
    }

    /** Reads a file back as bytes, which is what a file written as bytes has to be checked against. */
    readFileBytes(path: string): Uint8Array | undefined {
        return this.fileSystem.readBytes(path);
    }

    deleteFile(path: string): void {
        this.fileSystem.deleteFile(path);
    }

    listFiles(basePath: string = '/'): string[] {
        return this.fileSystem.listFiles(basePath);
    }

    /**
     * Every file under `basePath`, walked in slices that hand the thread back between them.
     *
     * This container runs on one thread -- a worker's, in a browser -- and that same thread is
     * the one a foreground child is using while it runs. A whole-tree walk of an installed
     * node_modules costs seconds of host time, and taking them in one synchronous pass leaves
     * the child nothing: it is what stopped `npx create-next-app` typed in the playground
     * terminal from ever reaching its prompt, because the file explorer asks for the whole tree
     * every second, so from the moment the install had written a few thousand files the walks
     * never stopped and the install got no thread time at all. Slicing the walk lets the child
     * run in the gaps, however large the tree is.
     */
    async listFilesPaced(basePath: string = '/'): Promise<string[]> {
        const root = basePath === '/' ? '/' : basePath.replace(/\/+$/, '') || '/';
        const files: string[] = [];
        const directories: string[] = [root];
        let entries: string[] = [];
        let directory = root;
        for (;;) {
            const sliceEnds = Date.now() + PACE_SLICE_MS;
            do {
                if (entries.length === 0) {
                    if (directories.length === 0) return files;
                    directory = directories.pop() as string;
                    try {
                        entries = this.fileSystem.listDirectory(directory);
                    } catch {
                        entries = [];
                    }
                    continue;
                }
                const name = entries.pop() as string;
                const path = directory === '/' ? `/${name}` : `${directory}/${name}`;
                if (this.fileSystem.isDirectory(path)) directories.push(path);
                else files.push(path);
            } while (Date.now() < sliceEnds);
            await new Promise<void>((resolve) => setTimeout(resolve, 0));
        }
    }

    createDirectory(path: string): void {
        this.fileSystem.createDirectory(path);
    }

    deleteDirectory(path: string): void {
        this.fileSystem.deleteDirectory(path);
    }

    listDirectory(path: string): string[] {
        return this.fileSystem.listDirectory(path);
    }

    /**
     * Process operations
     */
    /**
     * How a file with no executor of its own runs: through the interpreter its shebang names, with the
     * file as that interpreter's first argument -- `#!/usr/bin/env node` runs `node <file> <args>`, the
     * way the kernel runs it. A `node_modules/.bin` shim is such a file: a node script with no .js
     * name, so no executor claims it and a spawn of it reported ENOENT. Undefined when the name has an
     * executor already, is not a file, or names an interpreter the container cannot run.
     */
    private shebangInvocation(executable: string, args: string[], cwd: string): { executable: string; args: string[] } | undefined {
        if (this.processRegistry.findExecutor(executable) !== undefined) return undefined;
        const path = executable.startsWith('/')
            ? this.fileSystem.normalizePath(executable)
            : this.fileSystem.normalizePath(`${cwd.replace(/\/+$/, '')}/${executable}`);
        let content: string | undefined;
        try {
            content = this.fileSystem.readFile(path);
        } catch {
            return undefined;
        }
        if (content === undefined) return undefined;
        const match = /^#!([^\n]*)/.exec(content);
        if (match === null) return undefined;
        const tokens = match[1].trim().split(/\s+/).filter((token) => token !== '');
        if (tokens.length === 0) return undefined;
        const interpreter = tokens[0] === 'env' || tokens[0].endsWith('/env')
            ? tokens.slice(1).find((token) => !token.startsWith('-'))
            : tokens[0].split('/').pop();
        if (interpreter === undefined || interpreter === '') return undefined;
        if (this.processRegistry.findExecutor(interpreter) === undefined) return undefined;
        return { executable: interpreter, args: [path, ...args] };
    }

    async spawn(executablePath: string, args: string[] = [], parentPid?: number,options: SpawnOptions = {}): Promise<Process> {
        const cwd = options.cwd || CONTAINER_WORKDIR;
        /* The container's own interpreter: a spawn naming `process.execPath` runs node itself and
           not the file that stands at that path for a search of PATH to find -- the same mapping a
           guest's `child_process` makes, and the one that stops the shim's own shebang from running
           it as a script. */
        const named = executablePath === NODE_BINARY ? 'node' : executablePath;
        /* A file with no executor of its own -- a node_modules/.bin shim is one, a `node` script with
           no .js name -- runs through the interpreter its shebang names, the way the kernel runs it. */
        const shebang = this.shebangInvocation(named, args, cwd);
        const executable = shebang?.executable ?? named;
        const argv = shebang?.args ?? args;
        const executor = this.processRegistry.findExecutor(executable);
        if (!executor) {
            throw new Error(`No executor found for: ${named}`);
        }

        const pid = options.pid ?? this.processManager.getNextPid();
        const process = await executor.execute({
            executable,
            args: argv,
            cwd,
            env: options.env || {}
        }, pid, parentPid);

        // Set up general process handlers
        this.setupProcessEventHandlers(process);

        // Set up child process spawning for all processes
        this.setupChildProcessSpawning(process);

        // Add process to manager and start it
        this.processManager.addProcess(process);
        options.beforeStart?.(process);
        process.start().catch(console.error);
        
        return process;
    }
    
    private setupProcessEventHandlers(process: Process): void {
        // A child's output and errors are forwarded to its parent, which reports them; only root processes notify
        process.addEventListener(ProcessEvent.MESSAGE, (data: ProcessEventData) => {
            if (process.parentPid !== undefined) return;
            if (data.stdout) {
                this.notifyOutput(data.stdout);
            }
            if (data.stderr) {
                this.notifyOutput(data.stderr);
            }
        });

        process.addEventListener(ProcessEvent.ERROR, (data: ProcessEventData) => {
            if (process.parentPid !== undefined) return;
            if (data.error) {
                this.notifyOutput(`Error: ${data.error.message}\n`);
            }
        });

        process.addEventListener(ProcessEvent.EXIT, (data) => {
            if (process.parentPid !== undefined) return;
            if (data.exitCode) {
                this.notifyOutput(`Process exited with code: ${data.exitCode}\n`);
            }
        });
        
    }
    /** The running guest process behind a pid, as a delivery sink for the virtual network. */
    private guestSink(pid: number): NodeProcess | undefined {
        const process = this.processManager.getProcess(pid);
        return process instanceof NodeProcess ? process : undefined;
    }

    registerProcessExecutor(type: string, executor: ProcessExecutor): void {
        this.processRegistry.registerExecutor(type, executor);
    }
    
    /**
     * Register an output callback
     */
    onOutput(callback: (output: string) => void): () => void {
        this.outputCallbacks.push(callback);
        return () => {
            this.outputCallbacks = this.outputCallbacks.filter(cb => cb !== callback);
        };
    }

    private notifyOutput(output: string): void {
        this.outputCallbacks.forEach(callback => callback(output));
    }

    getProcess(pid: number): Process | undefined {
        return this.processManager.getProcess(pid);
    }

    listProcesses(): Process[] {
        return this.processManager.listProcesses();
    }

    /**
     * Get information about a process
     */
    getProcessInfo(process: Process): ProcessInfo {
        const stats = process.getStats();
        return {
            pid: stats.pid,
            ppid: stats.ppid,
            type: stats.type,
            state: stats.state,
            executablePath: stats.executablePath,
            args: stats.args,
            startTime: stats.startTime,
            endTime: stats.endTime,
            uptime: process.uptime ?? undefined
        };
    }
    // Add method to get child processes
    getChildProcesses(parentPid: number): Process[] {
        return this.processManager.listProcesses()
            .filter(process => process.parentPid === parentPid);
    }

    /**
     * Get process tree for a given process
     */
    getProcessTree(pid: number): ProcessTree {
        const process = this.processManager.getProcess(pid);
        if (!process) {
            throw new Error(`Process ${pid} not found`);
        }

        return {
            info: this.getProcessInfo(process),
            children: this.getChildProcesses(pid)
                .map(child => this.getProcessTree(child.pid))
        };
    }

    /**
     * Get full process tree starting from init process
     */
    getFullProcessTree(): ProcessTree[] {
        // Get all top-level processes (those without parent)
        const topLevelProcesses = this.processManager.listProcesses()
            .filter(process => !process.parentPid);

        return topLevelProcesses.map(process => this.getProcessTree(process.pid));
    }

    /**
     * Print process tree (useful for debugging)
     */
    printProcessTree(tree: ProcessTree, indent: string = ''): string {
        const { info } = tree;
        let output = `${indent}${info.pid} ${info.executablePath} (${info.state})`;

        if (info.uptime !== undefined) {
            output += ` - uptime: ${info.uptime}ms`;
        }
        output += '\n';

        for (const child of tree.children) {
            output += this.printProcessTree(child, indent + '  ');
        }

        return output;
    }
    /**
     * Terminate a process and all its children
     */
    async terminateProcessTree(pid: number): Promise<void> {
        const children = this.getChildProcesses(pid);

        // First terminate all children
        await Promise.all(
            children.map(child => this.terminateProcessTree(child.pid))
        );

        // Then terminate the process itself
        const process = this.processManager.getProcess(pid);
        if (process) {
            await process.terminate();
            this.processManager.removeProcess(pid);
        }
    }

    private setupChildProcessSpawning(process: Process): void {
        process.addEventListener(ProcessEvent.SPAWN_CHILD, (data: SpawnChildEventData) => {
            this.spawnChildProcess(process.pid, data.payload, data.callback);
        });
    }
    
    private async spawnChildProcess(
        parentPid: number,
        payload: ChildProcessPayload,
        callback: (result: ChildProcessResult) => void
    ): Promise<void> {

        let childPid:number|null=null
        try {
            const parentProcess = this.processManager.getProcess(parentPid);
            if (!parentProcess) {
                throw new Error(`Parent process ${parentPid} not found`);
            }

           

            let stdout = '';
            let stderr = '';
            /* A parent that runs the child in a pipe of its own takes the output out of the result, so
               writing it to the parent's terminal as well would print it twice: once where the pipe
               puts it and once where the child wrote it. */
            const silent = payload.silent === true;
            const stdin = payload.stdin;

            // Spawn the child process
            const childProcess = await this.spawn(
                payload.executable,
                payload.args,
                parentPid,  // Pass parent PID
                {
                    cwd: payload.cwd,
                    env: payload.env,
                    /* A child can finish its whole line -- a shell running one script -- inside the
                       call that starts it, so its listeners are installed before it starts and not
                       after the await above returns, which would drop everything it wrote. */
                    beforeStart: (child) => {
                        /* What the parent piped in: written once the child can take it, which is after
                           it is running, and followed by end of file, as it is in a shell. An empty
                           string is a pipe the writer closed without writing -- `printf '' | node` --
                           and is followed by that end of file too: a reader waiting on its input has
                           to see it, or it waits forever for bytes that are never coming. */
                        if (stdin !== undefined) {
                            const pipeStdin = () => {
                                try {
                                    if (stdin !== '') child.writeInput(stdin);
                                    child.endStdin();
                                } catch {
                                    /* a process that reads no input is exactly as it was */
                                }
                            };
                            if (child.state === ProcessState.RUNNING) pipeStdin();
                            else child.addEventListener(ProcessEvent.START, pipeStdin);
                        }

                        // Set up event handlers for the child process
                        child.addEventListener(ProcessEvent.MESSAGE, (data: ProcessEventData) => {
                            if (!silent) parentProcess.emit(ProcessEvent.MESSAGE, { ...data });
                            /* the parent sees the child's output as it arrives; the caller of spawnChild also
                               gets it in the result, so a lifecycle script's failure can be reported with its cause */
                            if (data.stdout) stdout += data.stdout;
                            if (data.stderr) stderr += data.stderr;
                        });

                        child.addEventListener(ProcessEvent.ERROR, (data: ProcessEventData) => {
                            if (data.error) {
                                if (!silent) parentProcess.emit(ProcessEvent.MESSAGE, { stderr: data.error.message + '\n' });
                                stderr += data.error.message + '\n';
                            }
                        });

                        child.addEventListener(ProcessEvent.EXIT, (data) => {
                            callback({
                                stdout,
                                stderr,
                                exitCode: data.exitCode ?? 1
                            });

                            // Clean up the process
                            this.processManager.removeProcess(child.pid);
                        });
                    }
                }
            );
            childPid=childProcess.pid

        } catch (error: any) {
            if (childPid){
                this.processManager.removeProcess(childPid);
            }
            callback({
                stdout: '',
                stderr: error.message,
                exitCode: 1
            });
        }
    }


    /**
     * Container Lifecycle
     */
    async dispose(): Promise<void> {
        if (this.disposed) return;
        this.disposed = true;
        this.debugLog('Disposing container');

        // Stop all network servers
        for (const server of this.listServers()) {
            this.networkManager.unregisterServer(server.port, server.type);
        }

        // Kill all processes
        await this.processManager.killAll();

        // Clear output callbacks
        this.outputCallbacks = [];

        /* Release every host relay and the listener observer before the hub is disposed. */
        this.stopWatchingListeners();
        for (const relay of [...this.relays]) this.finishInbound(relay, true);
        this.exposures.clear();
        this.emitExposures();

        // Dispose network manager
        this.networkManager.dispose();
        this.services.gatewayFetch = null;
        this.uplink?.close();
        this.uplink = undefined;
        this.network.setUplink(undefined);

        this.debugLog('Container disposed');
    }
}
