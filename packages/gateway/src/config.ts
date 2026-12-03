/**
 * Gateway options from the environment, shared by the Vite plugin and the command line, so the same variables mean the same thing
 * wherever the gateway runs.
 *
 *   OWC_GATEWAY=0                      turn the gateway off
 *   OWC_GATEWAY_ALLOW=rule,rule        open destinations beyond public ones (`10.0.0.0/8:5432`, `db.internal:3306`, `*.corp.example:*`)
 *   OWC_GATEWAY_ALLOW_HOST=5432,6379   let the container reach these ports on THIS machine as `host.docker.internal`
 *   OWC_GATEWAY_DENY=rule,rule         destinations to refuse whatever else says
 *   OWC_GATEWAY_ALLOWED_HOSTS=a,b      Host names the gateway serves besides localhost (a LAN name, a tunnel name)
 *   OWC_GATEWAY_ALLOWED_ORIGINS=o,o    page origins allowed besides the gateway's own (`https://playground.example.com`)
 *   OWC_GATEWAY_TOKEN=...              a fixed token (default: a new random one at every start)
 *   OWC_GATEWAY_ALLOW_REMOTE=1         serve peers that are not on this machine (only behind something that authenticates them)
 *   OWC_GATEWAY_SHARED=1               a gateway several people use: no allow rule can open a private address, refusals do not describe the network
 *
 * The `.localhost` namespace is reserved for `<label>.localhost` exposures. A Host name under it may never appear in
 * OWC_GATEWAY_ALLOWED_HOSTS: control routes (including the token-bearing /info endpoint) answer only on exact loopback names.
 */
import { DEFAULT_ALLOWED_HOSTS } from './access.js';
import type { GatewayOptions } from './server.js';

function list(value: string | undefined): string[] {
	return (value ?? '').split(',').map((entry) => entry.trim()).filter(Boolean);
}

export const HOST_ALIASES = ['host.docker.internal', 'host.owc.internal'];

export function optionsFromEnvironment(env: Record<string, string | undefined> = process.env, base: GatewayOptions = {}): GatewayOptions {
	const hostPorts = list(env.OWC_GATEWAY_ALLOW_HOST).map((port) => {
		if (!/^\d{1,5}(-\d{1,5})?$/.test(port)) throw new Error(`OWC_GATEWAY_ALLOW_HOST: "${port}" is not a port or a port range`);
		return port;
	});
	const aliases: Record<string, string> = { ...(base.policy?.aliases ?? {}) };
	const allow = [...(base.policy?.allow ?? []), ...list(env.OWC_GATEWAY_ALLOW)];
	if (hostPorts.length > 0) {
		for (const name of HOST_ALIASES) {
			aliases[name] = '127.0.0.1';
			allow.push(`${name}:${hostPorts.join(',')}`);
		}
	}
	const shared = ['1', 'true', 'on'].includes(env.OWC_GATEWAY_SHARED ?? '');
	const allowedHosts = [...(base.access?.allowedHosts ?? DEFAULT_ALLOWED_HOSTS), ...list(env.OWC_GATEWAY_ALLOWED_HOSTS)];
	for (const entry of allowedHosts) {
		if (entry.toLowerCase().replace(/\.$/, '').endsWith('.localhost')) {
			throw new Error(`OWC_GATEWAY_ALLOWED_HOSTS: "${entry}" is reserved for <label>.localhost exposures; control routes answer only on exact loopback names`);
		}
	}
	return {
		...base,
		token: env.OWC_GATEWAY_TOKEN || base.token,
		errorDetail: shared ? 'generic' : base.errorDetail,
		policy: { ...base.policy, allow, deny: [...(base.policy?.deny ?? []), ...list(env.OWC_GATEWAY_DENY)], aliases, overridable: shared ? [] : base.policy?.overridable },
		access: {
			allowRemote: ['1', 'true', 'on'].includes(env.OWC_GATEWAY_ALLOW_REMOTE ?? '') || base.access?.allowRemote,
			allowedHosts,
			allowedOrigins: [...(base.access?.allowedOrigins ?? []), ...list(env.OWC_GATEWAY_ALLOWED_ORIGINS)],
		},
	};
}

export function disabledByEnvironment(env: Record<string, string | undefined> = process.env): boolean {
	return env.OWC_GATEWAY === '0' || env.OWC_GATEWAY === 'false' || env.OWC_GATEWAY === 'off';
}

/** A one-line description of what the gateway will let through, for the start-up banner. */
export function describePolicy(options: GatewayOptions): string {
	const allow = options.policy?.allow ?? [];
	const open = allow.length === 0 ? 'public addresses only' : `public addresses and ${allow.length} allow rule${allow.length === 1 ? '' : 's'} (${allow.slice(0, 4).join(', ')}${allow.length > 4 ? ', ...' : ''})`;
	return open;
}
