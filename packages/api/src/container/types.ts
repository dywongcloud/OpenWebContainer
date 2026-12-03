export interface UplinkOption {
    /** ws:// or wss:// URL of the gateway's WebSocket. */
    url: string;
    /** The gateway's bearer token. */
    token: string;
    retryMs?: number;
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
    uplink?: UplinkOption | (() => Promise<UplinkOption | undefined>);
    onServerListen?: (port: number) => void;
    onServerClose?: (port: number) => void;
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
