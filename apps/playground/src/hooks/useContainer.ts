import { useEffect, useRef, useState } from 'react';
import { ContainerManager, discoverGateway, inspectGateway } from '@open-web-container/api';
import type { Exposed, GatewayConfig, GatewayInfo } from '@open-web-container/api';

/*
 * One container for the page.
 *
 * Mounting one per mount handed the app a container the next mount had already thrown away: the
 * teardown disposed the manager this hook had just published, so the write that followed -- the
 * demo file, and every file the reload restore puts back -- went into a disposed container, was
 * rejected as an unhandled promise or swallowed by the restore's own catch, and the session came
 * back on a container none of those writes had reached. The page runs one container for as long as
 * the page lives, so no mount pass can lose it.
 */
let pageContainer: ContainerManager | null = null;

/** Gateway discovery is repeated: a gateway restart mints a NEW token, and a page that kept the old
    one could never reconnect. configureGateway no-ops on a byte-equal config, so a steady poll does
    not disturb a live uplink. No token is logged, stored in a URL or kept in component state. */
const GATEWAY_POLL_MS = 5000;

function configOf(info: GatewayInfo): GatewayConfig {
    return {
        uplink: { url: info.url, token: info.token, gatewayFetchUrl: info.fetchUrl },
        gatewayFetch: { gatewayFetchUrl: info.fetchUrl, gatewayFetchToken: info.token }
    };
}

export function useContainer() {
    const containerRef = useRef<ContainerManager | null>(null);
    const [ready, setReady] = useState(false);
    const [servers, setServers] = useState<number[]>([]);
    const [gatewayEnabled, setGatewayEnabled] = useState(false);
    const [exposures, setExposures] = useState<Exposed[]>([]);

    useEffect(() => {
        if (!pageContainer) {
            /* A long host-side WebAssembly compile (Next's SWC fallback) is one uninterrupted
               stretch to the guest VM guard; ?budget=<ms> lets a heavy command finish without
               making the default runaway bound longer for everyone. */
            /* A non-finite or int32-overflowing budget would disarm the VM guard entirely or
               wrap the request timer, so clamp it to the same finite window the bridge uses. */
            const raw = Number(new URLSearchParams(window.location.search).get('budget'));
            const budget = Number.isFinite(raw) && raw > 0 && raw <= 600000 ? Math.floor(raw) : undefined;
            pageContainer = new ContainerManager({
                guestBudgetMs: budget,
                /* a gateway on the page's own server (vite.config.ts) lets the container reach databases over TCP */
                uplink: () => discoverGateway(),
                onExposure: (list) => setExposures(list),
                onServerListen: (port) => {
                    console.log('Server listening on port', port);
                    setServers((listening) => Array.from(new Set([...listening, port])));
                },
                onServerClose: (port) => {
                    console.log('Server closed on port', port);
                    setServers((listening) => listening.filter((s) => s !== port));
                }
            });
        }
        containerRef.current = pageContainer;
        /* A poll that the container cannot answer -- it is busy running a long command on its
           one thread -- must not surface as an unhandled rejection. */
        pageContainer.waitForReady().then(() => {
            setReady(true);
        }).catch((error) => {
            console.error('Container failed to initialize:', error);
        });
    }, []);

    useEffect(() => {
        if (!ready || !containerRef.current) return;
        let stopped = false;
        let inFlight = false;
        const container = containerRef.current;
        const poll = async (): Promise<void> => {
            if (stopped || inFlight) return;
            inFlight = true;
            try {
                const state = await inspectGateway();
                if (stopped) return;
                if (state.status !== 'enabled') {
                    setGatewayEnabled(false);
                    return;
                }
                await container.configureGateway(configOf(state.info));
                if (!stopped) setGatewayEnabled(true);
            } catch (error) {
                /* A discovery failure is not a fatal page error: the container keeps working with
                   whatever gateway configuration it already has. One line, no token in the message. */
                if (!stopped) console.warn('Gateway discovery failed:', error instanceof Error ? error.message : String(error));
            } finally {
                inFlight = false;
            }
        };
        void poll();
        const timer = setInterval(() => { void poll(); }, GATEWAY_POLL_MS);
        return () => {
            stopped = true;
            clearInterval(timer);
        };
    }, [ready]);

    useEffect(() => {
        if (!containerRef.current || !ready) return
        /* One poll in flight at a time. A 1s interval keeps issuing listServers while
           the worker's single thread is busy, so those requests queue behind the long
           command; skipping ticks until the previous one settles bounds the queue at
           exactly one. The request's own finite timeout (WorkerBridge) guarantees the
           flag is released, so the poll can never wedge. */
        let inFlight = false;
        let stopped = false;
        let lastError = '';
        let lastErrorAt = 0;
        let interval = setInterval(() => {
            const container = containerRef.current;
            if (!container || inFlight) return;
            inFlight = true;
            container.listActiveServers().then((resp)=>{
                if (!stopped) setServers(resp.ports)
            }).catch((error: unknown)=>{
                /* Handled, but not silently dropped: a genuine failure is logged, while
                   one identical error repeating is throttled so a stuck worker cannot
                   turn this poll into a console flood of its own. */
                const message = String((error as Error)?.message ?? error);
                const now = Date.now();
                if (message !== lastError || now - lastErrorAt >= 30000) {
                    lastError = message;
                    lastErrorAt = now;
                    console.error('listActiveServers poll failed:', error);
                }
            }).finally(()=>{
                inFlight = false;
            });
        }, 1000);
        return ()=>{
            stopped = true;
            clearInterval(interval)
        }
    }, [ready]);

    /** Guest-asked exposure. The gateway mints the host name and port; no client value is echoed. */
    const exposePort = async (port: number, kind: Exposed['kind']): Promise<Exposed> => {
        const container = containerRef.current;
        if (!container) throw new Error('the container is not ready');
        return container.expose(port, kind);
    };

    return {
        ready,
        container: containerRef.current,
        servers,
        gatewayEnabled,
        exposures,
        exposePort
    };
}
