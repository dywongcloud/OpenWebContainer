#!/usr/bin/env node
/**
 * owc-gateway: the gateway as its own web server, for a host that is not a Vite dev server. It can also serve a built playground from
 * the same origin (with the cross-origin-isolation headers the container needs), which makes one process the "dedicated host" that
 * gives a browser tab real TCP, DNS, loopback inbound exposures and buffered HTTP fetching.
 *
 *     owc-gateway --static apps/playground/dist --port 8787 --allow-host 5432,6379
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { describePolicy, optionsFromEnvironment } from './config.js';
import { createGateway } from './server.js';

const HELP = `owc-gateway [options]

  --port <n>              port to listen on (default 8787)
  --host <address>        address to bind (default 127.0.0.1; anything else needs --allowed-host and --allow-remote)
  --static <dir>          also serve this directory (a built playground) with the isolation headers the container needs
  --allow <rule>          open a destination beyond public ones; repeatable (10.0.0.0/8:5432, db.internal:3306, *.corp.example:*)
  --deny <rule>           refuse a destination whatever else says; repeatable
  --allow-host <ports>    let the container reach these ports of THIS machine as host.docker.internal (5432,6379)
  --allowed-host <name>   a Host name this server answers besides localhost; repeatable
  --allowed-origin <o>    a page origin allowed besides this server's own; repeatable
  --token <t>             a fixed token (default: a new random one at every start)
  --allow-remote          serve peers that are not on this machine (required with a non-loopback --host; put authentication in front)
  --shared                for a gateway several people use: no rule can open a private address, refusals do not describe the network
  --help

Environment: OWC_GATEWAY_ALLOW, OWC_GATEWAY_DENY, OWC_GATEWAY_ALLOW_HOST, OWC_GATEWAY_ALLOWED_HOSTS, OWC_GATEWAY_ALLOWED_ORIGINS, OWC_GATEWAY_TOKEN.
With no rules only public addresses are reachable. Put authentication in front of any server that is not on loopback.
Exposures are loopback-only even with --allow-remote: <label>.localhost HTTP names and allocated TCP ports are never served to
remote peers, and the .localhost namespace is reserved (it cannot be listed in --allowed-host).
`;

const TYPES: Record<string, string> = {
	'.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
	'.json': 'application/json', '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon',
	'.woff2': 'font/woff2', '.map': 'application/json', '.txt': 'text/plain; charset=utf-8',
};

function parseArguments(argv: string[]): { values: Map<string, string[]>; flags: Set<string> } {
	const values = new Map<string, string[]>();
	const flags = new Set<string>();
	for (let index = 0; index < argv.length; index++) {
		const argument = argv[index];
		if (!argument.startsWith('--')) throw new Error(`unexpected argument "${argument}"`);
		const name = argument.slice(2);
		if (name === 'help' || name === 'allow-remote' || name === 'shared') { flags.add(name); continue; }
		const value = argv[++index];
		if (value === undefined) throw new Error(`--${name} needs a value`);
		values.set(name, [...(values.get(name) ?? []), value]);
	}
	return { values, flags };
}

async function serveStatic(root: string, request: IncomingMessage, response: ServerResponse): Promise<void> {
	const headers = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' };
	if (request.method !== 'GET' && request.method !== 'HEAD') { response.writeHead(405, headers); response.end(); return; }
	let pathname: string;
	try { pathname = decodeURIComponent(new URL(request.url ?? '/', 'http://x.invalid').pathname); } catch { response.writeHead(400, headers); response.end(); return; }
	if (pathname.includes('\0')) { response.writeHead(400, headers); response.end(); return; }
	const candidate = path.resolve(root, '.' + path.posix.normalize('/' + pathname));
	const inside = (value: string) => value === root || value.startsWith(root + path.sep);
	let file = candidate;
	try {
		let stat = await fs.stat(file);
		if (stat.isDirectory()) { file = path.join(file, 'index.html'); stat = await fs.stat(file); }
		const real = await fs.realpath(file);
		if (!inside(real) || !stat.isFile()) throw new Error('outside');
	} catch {
		// a route of the single-page app (no extension) gets the app; a missing asset is a 404
		if (path.extname(pathname) !== '') { response.writeHead(404, headers); response.end('not found'); return; }
		file = path.join(root, 'index.html');
	}
	try {
		const body = await fs.readFile(file);
		response.writeHead(200, { ...headers, 'Content-Type': TYPES[path.extname(file)] ?? 'application/octet-stream', 'Content-Length': body.length });
		response.end(request.method === 'HEAD' ? undefined : body);
	} catch {
		response.writeHead(404, headers);
		response.end('not found');
	}
}

async function main(): Promise<void> {
	const { values, flags } = parseArguments(process.argv.slice(2));
	if (flags.has('help')) { process.stdout.write(HELP); return; }
	const one = (name: string) => values.get(name)?.[0];
	const many = (name: string) => values.get(name) ?? [];
	const host = one('host') ?? '127.0.0.1';
	const port = Number(one('port') ?? 8787);
	if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('--port must be a port number');
	const loopback = host === '127.0.0.1' || host === '::1' || host === 'localhost';
	if (!loopback && ((many('allowed-host').length === 0 && !process.env.OWC_GATEWAY_ALLOWED_HOSTS) || (!flags.has('allow-remote') && process.env.OWC_GATEWAY_ALLOW_REMOTE !== '1'))) {
		throw new Error(`refusing to listen on ${host} without --allowed-host <the name clients use> and --allow-remote: the gateway answers only Host names it was told about and only peers on this machine, and a server that others can reach needs authentication in front of it`);
	}
	const join = (variable: string, extra: string[]) => [process.env[variable], ...extra].filter(Boolean).join(',');
	const env = {
		...process.env,
		OWC_GATEWAY_ALLOW: join('OWC_GATEWAY_ALLOW', many('allow')),
		OWC_GATEWAY_DENY: join('OWC_GATEWAY_DENY', many('deny')),
		OWC_GATEWAY_ALLOW_HOST: join('OWC_GATEWAY_ALLOW_HOST', many('allow-host')),
		OWC_GATEWAY_ALLOWED_HOSTS: join('OWC_GATEWAY_ALLOWED_HOSTS', many('allowed-host')),
		OWC_GATEWAY_ALLOWED_ORIGINS: join('OWC_GATEWAY_ALLOWED_ORIGINS', many('allowed-origin')),
		OWC_GATEWAY_TOKEN: one('token') ?? process.env.OWC_GATEWAY_TOKEN,
		OWC_GATEWAY_ALLOW_REMOTE: flags.has('allow-remote') ? '1' : process.env.OWC_GATEWAY_ALLOW_REMOTE,
		OWC_GATEWAY_SHARED: flags.has('shared') ? '1' : process.env.OWC_GATEWAY_SHARED,
	};
	const options = optionsFromEnvironment(env);
	const gateway = createGateway(options);
	const root = one('static') === undefined ? null : await fs.realpath(path.resolve(one('static') as string));
	const server = createServer((request, response) => {
		if (gateway.handleRequest(request, response)) return;
		if (root !== null) void serveStatic(root, request, response);
		else { response.writeHead(404, { 'Content-Type': 'text/plain' }); response.end('owc-gateway: nothing is served here except ' + gateway.path); }
	});
	server.on('upgrade', (request, socket, head) => {
		if (!gateway.handleUpgrade(request, socket, head)) { socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); socket.destroy(); }
	});
	server.listen(port, host, () => {
		const address = server.address();
		const shown = typeof address === 'object' && address !== null ? address.port : port;
		process.stdout.write(`owc-gateway listening on http://${host.includes(':') ? `[${host}]` : host}:${shown}${gateway.path}\n  policy: ${describePolicy(options)}\n${root === null ? '' : `  serving ${root}\n`}`);
		if (!loopback) process.stderr.write('  WARNING: this server is not on loopback. The page it serves is handed a token that opens real network access: put authentication in front of it.\n');
	});
	const stop = () => {
		void gateway.close().then(() => {
			server.closeAllConnections();
			server.close(() => process.exit(0));
		}).catch((error: unknown) => {
			process.stderr.write(`owc-gateway: close failed (${error instanceof Error ? error.message : String(error)})\n`);
			process.exit(1);
		});
	};
	process.on('SIGINT', stop);
	process.on('SIGTERM', stop);
}

main().catch((error: unknown) => {
	process.stderr.write(`owc-gateway: ${error instanceof Error ? error.message : String(error)}\n`);
	process.exit(1);
});
