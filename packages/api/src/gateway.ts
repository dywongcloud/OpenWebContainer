import type { UplinkOption } from './container/types';

/**
 * Finds the gateway the page's own server offers (the playground's Vite server with the gateway plugin, or `owc-gateway`), and
 * answers what a ContainerManager needs to use it, or undefined when there is none. The information comes from the same origin
 * as the page, and only a page of that origin is given the token.
 */
export async function discoverGateway(options: { base?: string; path?: string; timeoutMs?: number } = {}): Promise<UplinkOption | undefined> {
    const base = options.base ?? (typeof location !== 'undefined' ? location.origin : undefined);
    if (base === undefined) return undefined;
    const path = options.path ?? '/__owc/gateway';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 3000);
    try {
        const response = await fetch(new URL(path + '/info', base), { cache: 'no-store', credentials: 'same-origin', signal: controller.signal });
        if (!response.ok) return undefined;
        const info = await response.json() as { enabled?: boolean; ws?: string; token?: string };
        if (info.enabled !== true || typeof info.ws !== 'string' || typeof info.token !== 'string') return undefined;
        const url = new URL(info.ws, base);
        url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
        return { url: url.href, token: info.token };
    } catch {
        return undefined;
    } finally {
        clearTimeout(timer);
    }
}
