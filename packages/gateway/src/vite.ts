/**
 * The gateway as a Vite plugin: the playground's own web server answers `/__owc/gateway/info` and upgrades `/__owc/gateway` to the
 * gateway's WebSocket, so a container in the page reaches databases through the machine that serves the page and nothing else has to be
 * started. It works in `vite` and `vite preview` and leaves Vite's own HMR upgrade alone (only the gateway's path is taken). Requests
 * and upgrades whose Host is a gateway-minted `<label>.localhost` name are claimed by the gateway before Vite's middleware can serve
 * playground files under that origin.
 *
 *     // vite.config.ts
 *     import { owcGateway } from '@open-web-container/gateway/vite';
 *     export default defineConfig({ plugins: [react(), owcGateway()] });
 *
 * The defaults are the safe ones: public destinations only, loopback Host names only, the page's own origin only. Open more with the
 * OWC_GATEWAY_* variables (config.ts) or the options below.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { describePolicy, disabledByEnvironment, optionsFromEnvironment } from './config.js';
import { createGateway, type Gateway, type GatewayOptions } from './server.js';

/** The slice of Vite's server this plugin uses (declared here so the gateway needs no dependency on Vite). */
interface ViteLikeServer {
	middlewares: { use(handler: (request: IncomingMessage, response: ServerResponse, next: () => void) => void): unknown };
	/** Vite's is an http, https or http2 server: only `on` is used. */
	httpServer: { on(event: string, listener: (...args: never[]) => void): unknown } | null;
	config: { logger: { info(message: string): void; warn(message: string): void } };
}

export interface OwcGatewayPluginOptions extends GatewayOptions {
	/** Turn the plugin off without removing it. The OWC_GATEWAY=0 variable does the same. */
	enabled?: boolean;
}

export interface OwcGatewayPlugin {
	name: string;
	apply?: 'serve' | 'build';
	configureServer(server: ViteLikeServer): void;
	configurePreviewServer(server: ViteLikeServer): void;
}

export function owcGateway(pluginOptions: OwcGatewayPluginOptions = {}): OwcGatewayPlugin {
	const { enabled = true, ...base } = pluginOptions;
	function attach(server: ViteLikeServer): void {
		if (!enabled || disabledByEnvironment()) {
			server.config.logger.info('  OpenWebContainer gateway: off (OWC_GATEWAY=1 turns it on; docs/external-databases.md)');
			return;
		}
		const options = optionsFromEnvironment(process.env, base);
		const instance = createGateway(options);
		server.middlewares.use((request, response, next) => {
			if (!instance.handleRequest(request, response)) next();
		});
		server.httpServer?.on('upgrade', ((request: IncomingMessage, socket: Duplex, head: Buffer) => {
			/* a false return leaves the socket to Vite's own HMR listener; true (including an exposure refusal) has already answered it */
			const claimed = instance.handleUpgrade(request, socket, head);
			if (!claimed) return;
		}) as never);
		server.httpServer?.on('close', () => {
			void instance.close().catch((error: unknown) => {
				server.config.logger.warn(`  OpenWebContainer gateway: close failed (${error instanceof Error ? error.message : String(error)})`);
			});
		});
		server.httpServer?.on('listening', (() => {
			const address = (server.httpServer as unknown as { address?: () => { address?: string } | string | null }).address?.();
			const host = typeof address === 'object' && address !== null ? address.address : undefined;
			if (host !== undefined && host !== '127.0.0.1' && host !== '::1' && options.access?.allowRemote !== true) {
				server.config.logger.warn(`  OpenWebContainer gateway: this server listens on ${host}, so other machines can reach it; they are refused (only this machine is served) unless OWC_GATEWAY_ALLOW_REMOTE=1`);
			}
		}) as never);
		server.config.logger.info(`  OpenWebContainer gateway: ${describePolicy(options)}`);
	}

	return {
		name: 'open-web-container-gateway',
		apply: 'serve',
		configureServer: attach,
		configurePreviewServer: attach,
	};
}

export type { Gateway, GatewayOptions };
