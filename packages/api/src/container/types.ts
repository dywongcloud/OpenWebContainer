export interface UplinkOption {
    /** ws:// or wss:// URL of the gateway's WebSocket. */
    url: string;
    /** The gateway's bearer token. */
    token: string;
    retryMs?: number;
    /** Optional absolute http(s) URL of the gateway's buffered POST fetch endpoint. */
    gatewayFetchUrl?: string;
}

/** What `/__owc/gateway/info` hands the page when a gateway is enabled. Every field is gateway data, never a page choice. */
export interface GatewayInfo {
    url: string;
    token: string;
    /** Absolute http(s) URL of the POST fetch endpoint on the page's own origin. */
    fetchUrl: string;
    retryMs?: number;
}

/** Either shape an embedder may hand `uplink`: a literal option or the result of `discoverGateway()`. */
export type UplinkDiscovery = UplinkOption | GatewayInfo;

export type ExposureKind = 'tcp' | 'http';

/** Mirror of the frozen wire `Exposed`: the gateway mints every id, host, port and URL. */
export interface Exposed {
    id: number;
    kind: ExposureKind;
    targetPort: number;
    host: string;
    port: number | null;
    url: string | null;
}

/** Explicit, optional configuration for the buffered gateway fetch proxy. */
export interface GatewayFetchConfig {
    /** Absolute http(s) URL of POST /__owc/gateway/fetch; no credentials, query or fragment. */
    gatewayFetchUrl: string;
    /** Bearer token, sent only in the x-owc-gateway-token HEADER. */
    gatewayFetchToken: string;
    gatewayFetchMaxBytes?: number;
    gatewayFetchTimeoutMs?: number;
}

/** One runtime gateway configuration: both halves are explicit, and null switches egress off. */
export interface GatewayConfig {
    uplink: UplinkOption | null;
    gatewayFetch: GatewayFetchConfig | null;
}

export interface ContainerOptions {
    debug?: boolean;
    maxProcesses?: number;
    memoryLimit?: number;
    coep?: 'require-corp' | 'credentialless' | 'none';
    guestBudgetMs?: number;
    /** false leaves async functions as written; the default lowers those of the Next.js runtime so request state survives an await. */
    asyncLowering?: boolean;
    /**
     * The gateway the container reaches the network through, or a function that finds it (see `discoverGateway`): a container
     * with one can connect to databases and other hosts over TCP; without one nothing leaves it. The function may answer
     * undefined (no gateway here) and is awaited before the worker starts.
     */
    uplink?: UplinkDiscovery | (() => Promise<UplinkDiscovery | undefined>);
    /**
     * Optional explicit gateway fetch configuration. When absent it is derived from `uplink.gatewayFetchUrl` (or
     * `discoverGateway()`'s `fetchUrl`) and the same bearer token, so the existing discovery thunk keeps working.
     */
    gatewayFetch?: GatewayFetchConfig | null;
    onServerListen?: (port: number) => void;
    onServerClose?: (port: number) => void;
    /** Full, gateway-minted snapshot of active exposures; replaces, never merges, the page's list. */
    onExposure?: (exposures: Exposed[]) => void;
}

export interface ContainerStats {
    network: NetworkStats;
    processes: {
        pid: number;
        type: string;
        state: string;
        uptime: number | null;
    } [];
}

export interface NetworkStats {
    servers: {
        total: number;
        active: number;
        byType: any;
    };
    connections: {
        total: number;
        active: number;
        byServer: Record<string, number>;
    };
    traffic: {
        bytesReceived: number;
        bytesSent: number;
        requestsTotal: number;
        requestsSuccess: number;
        requestsFailed: number;
        avgResponseTime: number;
    };
    requestsPerMinute: number;
}
