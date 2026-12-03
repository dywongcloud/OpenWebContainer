import { WorkerBridge } from '../worker/bridge';
import { VirtualProcess } from '../process/process';
import { ContainerOptions, ContainerStats, Exposed, GatewayConfig, GatewayFetchConfig, UplinkDiscovery, UplinkOption } from './types';
import { ProcessOptions } from '../process/types';
import { ProcessEvent } from '../process/types';
import { HostRequest, IframeBridge } from '../iframe/bridge';

/**
 * How long a request to a guest server may wait for its answer. A page can take minutes to render in
 * the container (the first request of a Next.js development server compiles and renders for several),
 * and the worker's 30 s default for the rest of its messages would cut it off long before. The worker
 * gives up on a request at 30 minutes itself (`network/virtual/host-http.ts`) and answers with an
 * error; this is a little longer so that its answer, not this timer, is what the caller sees.
 */
const HTTP_REQUEST_TIMEOUT_MS = 30 * 60 * 1000 + 30 * 1000;
/** A bounded wait for a control-plane round trip; a gateway refresh must never hang the page. */
const GATEWAY_REQUEST_TIMEOUT_MS = 30000;

/** The token alphabet the gateway accepts as a WebSocket subprotocol; also rules out header injection. */
const BEARER_TOKEN_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{22,}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}

/** Total, explicit validation of the gateway message payload. No field is ever echoed into a log. */
function parseGatewayConfig(value: unknown): GatewayConfig | null {
    if (value === null || value === undefined || !isRecord(value)) return null;
    const uplinkValue = value.uplink;
    let uplink: { url: string; token: string; retryMs?: number; gatewayFetchUrl?: string } | null = null;
    if (isRecord(uplinkValue) && typeof uplinkValue.url === 'string' && typeof uplinkValue.token === 'string'
        && BEARER_TOKEN_PATTERN.test(uplinkValue.token)) {
        uplink = { url: uplinkValue.url, token: uplinkValue.token };
        if (typeof uplinkValue.retryMs === 'number' && Number.isFinite(uplinkValue.retryMs)
            && Number.isInteger(uplinkValue.retryMs) && uplinkValue.retryMs > 0) uplink.retryMs = uplinkValue.retryMs;
        if (typeof uplinkValue.gatewayFetchUrl === 'string') uplink.gatewayFetchUrl = uplinkValue.gatewayFetchUrl;
        else if (typeof uplinkValue.fetchUrl === 'string') uplink.gatewayFetchUrl = uplinkValue.fetchUrl;
    }
    const fetchValue = value.gatewayFetch;
    let gatewayFetch: GatewayFetchConfig | null = null;
    if (isRecord(fetchValue) && typeof fetchValue.gatewayFetchUrl === 'string'
        && typeof fetchValue.gatewayFetchToken === 'string' && BEARER_TOKEN_PATTERN.test(fetchValue.gatewayFetchToken)) {
        gatewayFetch = { gatewayFetchUrl: fetchValue.gatewayFetchUrl, gatewayFetchToken: fetchValue.gatewayFetchToken };
        if (typeof fetchValue.gatewayFetchMaxBytes === 'number' && Number.isFinite(fetchValue.gatewayFetchMaxBytes)
            && Number.isInteger(fetchValue.gatewayFetchMaxBytes) && fetchValue.gatewayFetchMaxBytes > 0) {
            gatewayFetch.gatewayFetchMaxBytes = fetchValue.gatewayFetchMaxBytes;
        }
        if (typeof fetchValue.gatewayFetchTimeoutMs === 'number' && Number.isFinite(fetchValue.gatewayFetchTimeoutMs)
            && Number.isInteger(fetchValue.gatewayFetchTimeoutMs) && fetchValue.gatewayFetchTimeoutMs > 0) {
            gatewayFetch.gatewayFetchTimeoutMs = fetchValue.gatewayFetchTimeoutMs;
        }
    }
    return { uplink, gatewayFetch };
}

/** A byte-equal configuration is a no-op, so a periodic discovery poll cannot drop live streams. */
function sameGatewayConfig(left: GatewayConfig | null, right: GatewayConfig | null): boolean {
    if (left === null || right === null) return left === right;
    return left.uplink?.url === right.uplink?.url
        && left.uplink?.token === right.uplink?.token
        && left.uplink?.retryMs === right.uplink?.retryMs
        && left.uplink?.gatewayFetchUrl === right.uplink?.gatewayFetchUrl
        && left.gatewayFetch?.gatewayFetchUrl === right.gatewayFetch?.gatewayFetchUrl
        && left.gatewayFetch?.gatewayFetchToken === right.gatewayFetch?.gatewayFetchToken
        && left.gatewayFetch?.gatewayFetchMaxBytes === right.gatewayFetch?.gatewayFetchMaxBytes
        && left.gatewayFetch?.gatewayFetchTimeoutMs === right.gatewayFetch?.gatewayFetchTimeoutMs;
}

/** Total validation of one gateway-minted exposure answer. */
function parseExposed(value: unknown): Exposed | null {
    if (!isRecord(value)) return null;
    if (!Number.isInteger(value.id) || (value.id as number) <= 0) return null;
    if (value.kind !== 'tcp' && value.kind !== 'http') return null;
    if (!Number.isInteger(value.targetPort) || (value.targetPort as number) < 1 || (value.targetPort as number) > 65535) return null;
    if (typeof value.host !== 'string') return null;
    if (value.port !== null && (!Number.isInteger(value.port) || (value.port as number) < 0 || (value.port as number) > 65535)) return null;
    if (value.url !== null && typeof value.url !== 'string') return null;
    return {
        id: value.id as number,
        kind: value.kind,
        targetPort: value.targetPort as number,
        host: value.host,
        port: value.port as number | null,
        url: value.url as string | null
    };
}

/** A full snapshot, never a delta: every entry is validated and copied. */
function parseExposures(value: unknown): Exposed[] {
    if (!Array.isArray(value)) return [];
    const out: Exposed[] = [];
    for (const item of value) {
        const parsed = parseExposed(item);
        if (parsed !== null) out.push(parsed);
    }
    return out;
}

/** The goto URL is untrusted data: only a plain loopback http(s) URL may become an anchor. */
export function safeExposureHref(value: string | null): string | null {
    if (value === null || typeof value !== 'string' || value.length === 0 || value.length > 2048) return null;
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        return null;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.username !== '' || url.password !== '') return null;
    const host = url.hostname;
    const loopback = host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1'
        || /^[a-z2-7]{16}\.localhost$/.test(host);
    if (!loopback) return null;
    return url.href;
}

/** Handlers installed explicitly by the page; no module-level or ambient state. */
export interface ContainerHandlers {
    onServerListen?: (port: number) => void;
    onServerClose?: (port: number) => void;
    onExposure?: (exposures: Exposed[]) => void;
}

export class ContainerManager {
    private worker: WorkerBridge;
    private iframeBridge?: IframeBridge;
    private processes: Map<number, VirtualProcess>;
    private options: ContainerOptions;
    private ready: Promise<void>;
    private _isReady: boolean = false;
    private _disposed: boolean = false;
    private onServerListen?: (port: number) => void;
    private onServerClose?: (port: number) => void;
    private handlers: ContainerHandlers = {};
    private exposures: Exposed[] = [];
    /** The last applied capability, private and with no getter: the bearer token never leaves this field. */
    private appliedGateway: GatewayConfig | null = null;

    constructor(options: ContainerOptions = {}) {
        this.options = {
            debug: false,
            maxProcesses: 10,
            memoryLimit: 512 * 1024 * 1024, // 512MB
            coep: 'none',
            ...options
        };

        this.processes = new Map();
        this.worker = new WorkerBridge();
        this.onServerListen = options.onServerListen;
        this.onServerClose = options.onServerClose;
        this.handlers = {
            onServerListen: options.onServerListen,
            onServerClose: options.onServerClose,
            onExposure: options.onExposure
        };
        /* Register before the initialize await: an exposure snapshot emitted during start-up must
           reach the page, not be dropped while the worker boot has no listener. */
        this.worker.onMessage(this.handleWorkerMessage.bind(this));
        this.ready = this.initialize();
    }

    /** Installs (or clears) the page's sinks explicitly; returns nothing and keeps no global state. */
    setHandlers(handlers: ContainerHandlers): void {
        this.handlers = {
            onServerListen: handlers.onServerListen,
            onServerClose: handlers.onServerClose,
            onExposure: handlers.onExposure
        };
        this.onServerListen = handlers.onServerListen;
        this.onServerClose = handlers.onServerClose;
    }

    /** A defensive copy of the last validated, gateway-minted snapshot. */
    listExposures(): Exposed[] {
        return this.exposures.map((exposure) => ({
            id: exposure.id,
            kind: exposure.kind,
            targetPort: exposure.targetPort,
            host: exposure.host,
            port: exposure.port,
            url: exposure.url
        }));
    }

    /**
     * Applies a fresh gateway configuration through a configureGateway worker message. A byte-equal
     * value is a no-op, so a 5 s discovery poll cannot drop live streams; a changed token reaches
     * Uplink.reconfigure and reconnects without a page reload. Every rejection is propagated.
     */
    async configureGateway(config: GatewayConfig | null): Promise<void> {
        await this.ready;
        if (this._disposed) throw new Error('Container has been disposed');
        const parsed = config === null ? null : parseGatewayConfig(config);
        if (sameGatewayConfig(this.appliedGateway, parsed)) return;
        const response = await this.worker.sendMessage({ type: 'configureGateway', payload: parsed }, GATEWAY_REQUEST_TIMEOUT_MS);
        if (response.type !== 'gatewayConfigured') throw new Error('Invalid worker response');
        this.appliedGateway = parsed;
    }

    /** Typed expose(port, kind): only the port and kind are sent; the result is the gateway's own data. */
    async expose(port: number, kind: Exposed['kind']): Promise<Exposed> {
        await this.ready;
        if (this._disposed) throw new Error('Container has been disposed');
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid exposure port');
        if (kind !== 'tcp' && kind !== 'http') throw new Error('Invalid exposure kind');
        const response = await this.worker.sendMessage({ type: 'expose', payload: { port, kind } }, GATEWAY_REQUEST_TIMEOUT_MS);
        if (response.type !== 'exposed') throw new Error('Invalid worker response');
        const exposure = parseExposed(response.payload.exposure);
        if (exposure === null) throw new Error('Invalid worker response');
        return exposure;
    }

    waitForReady(): Promise<void> {
        return this.ready;
    }

    private async initialize(): Promise<void> {
        if (this._disposed) {
            throw new Error('Container has been disposed');
        }

        try {
            // The gateway is looked up first (it may be a function that asks the page's own server), so a failure to find one leaves
            // the container working without it rather than not starting.
            let uplink = this.options.uplink;
            if (typeof uplink === 'function') {
                try { uplink = await uplink(); } catch { uplink = undefined; }
            }
            const resolved: UplinkDiscovery | undefined = uplink ?? undefined;
            const uplinkOption: UplinkOption | null = resolved === undefined ? null : {
                url: resolved.url,
                token: resolved.token,
                ...(resolved.retryMs !== undefined ? { retryMs: resolved.retryMs } : {}),
                ...('fetchUrl' in resolved && typeof resolved.fetchUrl === 'string'
                    ? { gatewayFetchUrl: resolved.fetchUrl }
                    : 'gatewayFetchUrl' in resolved && typeof resolved.gatewayFetchUrl === 'string'
                        ? { gatewayFetchUrl: resolved.gatewayFetchUrl } : {})
            };
            const gatewayFetch = this.options.gatewayFetch === undefined && uplinkOption !== null
                && uplinkOption.gatewayFetchUrl !== undefined && BEARER_TOKEN_PATTERN.test(uplinkOption.token)
                ? { gatewayFetchUrl: uplinkOption.gatewayFetchUrl, gatewayFetchToken: uplinkOption.token }
                : null;
            // Initialize worker with options
            await this.worker.initialize({
                debug: this.options.debug,
                memoryLimit: this.options.memoryLimit,
                coep: this.options.coep,
                guestBudgetMs: this.options.guestBudgetMs,
                asyncLowering: this.options.asyncLowering,
                uplink: uplinkOption,
                gatewayFetch: this.options.gatewayFetch ?? gatewayFetch
            });
            this.appliedGateway = uplinkOption === null && gatewayFetch === null
                ? null
                : { uplink: uplinkOption, gatewayFetch: this.options.gatewayFetch ?? gatewayFetch };

            this._isReady = true;
        } catch (error) {
            this._disposed = true;
            throw error;
        }
    }

    private handleWorkerMessage(message: any): void {
        switch (message.type) {
            case 'processOutput':
                const process = this.processes.get(message.payload.pid);
                if (process) {
                    process.emit(ProcessEvent.OUTPUT, {
                        output: message.payload.output,
                        isError: message.payload.isError
                    });
                }
                break;

            case 'processExit':
                const exitingProcess = this.processes.get(message.payload.pid);
                if (exitingProcess) {
                    exitingProcess.emit(ProcessEvent.EXIT, {
                        exitCode: message.payload.exitCode
                    });
                    this.processes.delete(message.payload.pid);
                }
                break;

            case 'processError':
                const errorProcess = this.processes.get(message.payload.pid);
                if (errorProcess) {
                    errorProcess.emit(ProcessEvent.ERROR, {
                        error: new Error(message.payload.error)
                    });
                }
                break;

            case 'containerStats':
                // Handle container stats updates
                break;

            case 'containerError':
                // Handle container-level errors
                if (this.options.debug) {
                    console.error('Container error:', message.payload.error);
                }
                break;
            case 'onServerListen':
                if(this.options.onServerListen){
                    this.options.onServerListen(message.payload.port)
                }
                if (this.handlers.onServerListen !== undefined && this.handlers.onServerListen !== this.options.onServerListen) {
                    this.handlers.onServerListen(message.payload.port);
                }
                break;
            case 'onServerClose':
                if(this.options.onServerClose){
                    this.options.onServerClose(message.payload.port)
                }
                if (this.handlers.onServerClose !== undefined && this.handlers.onServerClose !== this.options.onServerClose) {
                    this.handlers.onServerClose(message.payload.port);
                }
                break;
            case 'onExposure':
                /* A full snapshot replaces the cached list; a malformed entry is dropped, never a
                   client-supplied URL is built here. */
                this.exposures = parseExposures(message.payload?.exposures);
                if (this.handlers.onExposure) {
                    this.handlers.onExposure(this.listExposures());
                }
                if (this.options.onExposure !== undefined && this.options.onExposure !== this.handlers.onExposure) {
                    this.options.onExposure(this.listExposures());
                }
                break;
        }
    }

    /**
     * Spawn a new process in the container
     */
    async spawn(
        command: string,
        args: string[] = [],
        options: ProcessOptions = {}
    ): Promise<VirtualProcess> {
        await this.ready;

        if (this._disposed) {
            throw new Error('Container has been disposed');
        }

        if (this.processes.size >= this.options.maxProcesses!) {
            throw new Error(`Maximum process limit (${this.options.maxProcesses}) reached`);
        }

        try {
            const response = await this.worker.sendMessage({
                type: 'spawn',
                payload: {
                    command,
                    args,
                    options: {
                        cwd: options.cwd || '/',
                        env: options.env || {},
                    }
                }
            });

            if (response.type !== 'spawned') {
                throw new Error('Invalid worker response');
            }

            const process = new VirtualProcess(
                response.payload.pid,
                command,
                args,
                this.worker
            )

            this.processes.set(process.pid, process);
            return process;

        } catch (error: any) {
            throw new Error(`Failed to spawn process: ${error.message}`);
        }
    }

    /**
     * Get a running process by PID
     */
    getProcess(pid: number): VirtualProcess | undefined {
        return this.processes.get(pid);
    }

    /**
     * List all running processes
     */
    listProcesses(): VirtualProcess[] {
        return Array.from(this.processes.values());
    }

    /**
     * Get container statistics
     */
    async getStats(): Promise<ContainerStats> {
        await this.ready;

        if (this._disposed) {
            throw new Error('Container has been disposed');
        }

        const response = await this.worker.sendMessage({
            type: 'getStats'
        });

        if (response.type === 'stats') {
            return response.payload;
        }
        throw new Error("Invalid response type")

    }

    /**
     * Kill all processes and clean up resources
     */
    async dispose(): Promise<void> {
        if (this._disposed) return;

        // Mark as disposed immediately to prevent new operations
        this._disposed = true;

        try {
            // Wait for container to be ready before disposing
            await this.ready;

            // Kill all processes
            const killPromises = Array.from(this.processes.values()).map(
                process => process.kill()
            );
            await Promise.all(killPromises);

            // Clear process map
            this.processes.clear();

            // Dispose worker
            await this.worker.dispose();

        } catch (error) {
            // Log error but don't throw, as we're disposing
            if (this.options.debug) {
                console.error('Error during container disposal:', error);
            }
        }
    }

    /**
     * Write a file to the container's filesystem
     */
    async writeFile(path: string, content: string): Promise<void> {
        await this.ready;

        if (this._disposed) {
            throw new Error('Container has been disposed');
        }

        await this.worker.sendMessage({
            type: 'writeFile',
            payload: { path, content }
        });
    }

    /**
     * Read a file from the container's filesystem
     */
    async readFile(path: string): Promise<string> {
        await this.ready;

        if (this._disposed) {
            throw new Error('Container has been disposed');
        }

        const response = await this.worker.sendMessage({
            type: 'readFile',
            payload: { path }
        });
        if (response.type !== 'fileRead') {
            throw new Error("Invalid response type");
        }
        return response.payload.content.toString();
    }
    async deleteFile(path: string, recursive?: boolean): Promise<void> {
        await this.ready;

        if (this._disposed) {
            throw new Error('Container has been disposed');
        }

        try {
            await this.worker.sendMessage({
                type: 'deleteFile',
                payload: { path, recursive }
            });
        } catch (error: any) {
            throw new Error(`Failed to delete file: ${error.message}`);
        }
    }

    async listFiles(path?: string): Promise<string[]> {
        await this.ready;

        if (this._disposed) {
            throw new Error('Container has been disposed');
        }

        try {
            /* The whole tree, walked on the container's one thread: an install that has written
               tens of thousands of files takes longer than the default request budget to walk, and
               the walk hands the thread back as it goes so the command the terminal is running
               keeps it too. Cutting the walk short at the default budget only makes the caller ask
               again at once, which is what left a foreground install with no thread at all. */
            const result = await this.worker.sendMessage({
                type: 'listFiles',
                payload: { path }
            }, this.options.guestBudgetMs !== undefined
                ? Math.min(Math.max(180000, Math.floor(this.options.guestBudgetMs) + 30000), 2147483647)
                : 180000);
            if (result.type !== 'fileList') {
                throw new Error("Invalid response type");
            }
            return result.payload.files;
        } catch (error: any) {
            throw new Error(`Failed to list files: ${error.message}`);
        }
    }

    async createDirectory(path: string): Promise<void> {
        await this.ready;

        if (this._disposed) {
            throw new Error('Container has been disposed');
        }

        try {
            await this.worker.sendMessage({
                type: 'createDirectory',
                payload: { path }
            });
        } catch (error: any) {
            throw new Error(`Failed to create directory: ${error.message}`);
        }
    }

    async listDirectory(path: string): Promise<string[]> {
        await this.ready;

        if (this._disposed) {
            throw new Error('Container has been disposed');
        }

        try {
            const result = await this.worker.sendMessage({
                type: 'listDirectory',
                payload: { path }
            });
            if (result.type !== 'directoryList') {
                throw new Error("Invalid response type");
            }
            return result.payload.directories;
        } catch (error: any) {
            throw new Error(`Failed to list directory: ${error.message}`);
        }
    }

    /**
     * Network Operations
     */
    async handleHttpRequest(request: HostRequest, port: number): Promise<Response> {
        const id = crypto.randomUUID();

        try {
            // Convert headers to plain object
            const headers: Record<string, string> = request.headers||{};

            // Get body if present
            let body: string | undefined;
            if (request.body) {
                body = await request.body;
            }

            const response = await this.worker.sendMessage({
                type: 'httpRequest',
                payload: {
                    request: {
                        id,
                        method: request.method,
                        url: request.url,
                        headers,
                        body,
                        port,
                        hostname:'localhost'
                    },
                    port
                }
            }, HTTP_REQUEST_TIMEOUT_MS);

            if (response.type === 'networkError') {
                throw new Error(response.payload.response.error);
            }
            if (response.type === 'httpResponse') {
                let resData=response.payload.response;
                return new Response(resData.body, {
                    status: resData.status,
                    statusText: resData.statusText,
                    headers: resData.headers
                });
            }
            throw new Error(`Invalid response type: ${response.type}`);
        } catch (error: any) {
            throw new Error(`HTTP request failed: ${error.message}`);
        }
    }

    async listActiveServers() {
        try {
            const response = await this.worker.sendMessage({
                type: 'listServers'
            });
            if (response.type === 'serverList') {
                return response.payload;
            }
            throw new Error(`Invalid response type: ${response.type}`);
        } catch (error: any) {
            throw new Error(`List server failed: ${error.message}`);
        }

    }

    /**
     * Preview 
     */
    createPreview(options: {
        port: number;
        styles?: Partial<CSSStyleDeclaration>;
    }) {
        if (this.iframeBridge) {
            this.iframeBridge.dispose();
        }

        this.iframeBridge = new IframeBridge({
            port: options.port,
            onRequest: (req)=>this.handleHttpRequest(req,options.port), 
            styles: options.styles
        });
        return this.iframeBridge;
    }

    /**
     * Check if the container is ready
     */
    get isReady(): boolean {
        return this._isReady;
    }

    /**
     * Check if the container has been disposed
     */
    get isDisposed(): boolean {
        return this._disposed;
    }

    /**
     * Get the current process count
     */
    get processCount(): number {
        return this.processes.size;
    }

    /**
     * Get container options. `uplink`, `gatewayFetch`, `onServerListen`, `onServerClose` and
     * `onExposure` are omitted: a literal uplink or fetch config carries the bearer token, and a
     * public getter must never hand that token (or a page callback) back to arbitrary callers.
     */
    get containerOptions(): Readonly<ContainerOptions> {
        const { uplink: _uplink, gatewayFetch: _gatewayFetch, onServerListen: _onServerListen,
            onServerClose: _onServerClose, onExposure: _onExposure, ...rest } = this.options;
        void _uplink;
        void _gatewayFetch;
        void _onServerListen;
        void _onServerClose;
        void _onExposure;
        return { ...rest };
    }
}
