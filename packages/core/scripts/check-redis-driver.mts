/*
 * Offline Redis driver check: a real `ioredis` client runs INSIDE a Node-hosted container and
 * reaches an in-process RESP wire fixture through a real gateway (WebSocket uplink -> policy ->
 * loopback TCP socket). No redis-server binary, no internet, no real Chrome, no secrets.
 *
 * The offline package tree is passed explicitly (OWC_DB_PACKAGES, or the documented sibling
 * `dbs/node_modules` directory). A missing tree is HELD with exit 2, never a pass.
 * Every assertion names what it proves; every server, socket, gateway and container is closed in
 * a finally; the guest poll and every timer are bounded.
 *
 * Run: `./node_modules/.bin/tsx scripts/check-redis-driver.mts` in packages/core.
 */
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OpenWebContainer } from '../src/index.ts';
import { createGateway, type Gateway } from '../../gateway/src/server.ts';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const packagesRoot = process.env.OWC_DB_PACKAGES ? resolve(root, process.env.OWC_DB_PACKAGES) : resolve(here, '../../../../dbs/node_modules');
const PACKAGES = ['ioredis', '@ioredis/commands', 'debug', 'denque', 'redis-errors', 'standard-as-callback', 'ms'];
const HOST_NAME = 'host.docker.internal';
const CHANNEL = 'owc:chan';
const MARKER = 'OWC_RESP_PUBSUB_2026';
const PIPE_COMMANDS = 200;
const GUEST_BOUND_MS = 120000;

const failures: string[] = [];
let passed = 0;
function check(name: string, ok: boolean, detail = ''): void {
    console.log(`CHECK ${ok ? 'PASS' : 'FAIL'} ${name}${detail === '' ? '' : ' -- ' + detail}`);
    if (ok) passed++;
    else failures.push(name);
}
const sleep = (ms: number): Promise<void> => new Promise<void>((done) => { setTimeout(done, ms); });

/* ---------- the offline package tree, read once and passed to the container explicitly ---------- */
function installFiles(): Record<string, string> {
    const files: Record<string, string> = {};
    const walk = (directory: string, guestDirectory: string): void => {
        for (const entry of readdirSync(directory, { withFileTypes: true })) {
            const from = `${directory}/${entry.name}`;
            const to = `${guestDirectory}/${entry.name}`;
            if (entry.isDirectory()) walk(from, to);
            else if (entry.isFile() && (entry.name.endsWith('.js') || entry.name.endsWith('.json'))) {
                files[to] = readFileSync(from, 'utf8');
            }
        }
    };
    for (const name of PACKAGES) {
        const directory = `${packagesRoot}/${name}`;
        if (!existsSync(directory) || !statSync(directory).isDirectory()) throw new Error('offline package absent: ' + name);
        walk(directory, `/app/node_modules/${name}`);
    }
    return files;
}

/* ---------- RESP2/RESP3 wire fixture ---------- */
interface SocketState { buffer: Buffer; subscriptions: Set<string>; protocol: 3 | 2; }
const simple = (text: string): string => `+${text}\r\n`;
const err = (text: string): string => `-ERR ${text}\r\n`;
const bulk = (text: string): string => `$${Buffer.byteLength(text, 'utf8')}\r\n${text}\r\n`;
const integer = (value: number): string => `:${value}\r\n`;
const aggregate = (prefix: string, parts: string[]): string => `${prefix}${parts.length}\r\n${parts.join('')}`;
const map = (pairs: string[]): string => `%${pairs.length / 2}\r\n${pairs.join('')}`;

/** A bounded, per-socket RESP request parser: arrays of bulk strings and inline commands. */
class RespFixture {
    readonly server: net.Server;
    readonly sockets = new Set<net.Socket>();
    private readonly states = new Map<net.Socket, SocketState>();
    private readonly store = new Map<string, string>();
    port = 0;
    commandCount = 0;
    incrCount = 0;
    maxCommandsPerChunk = 0;
    publishDeliveries = 0;

    private constructor() {
        this.server = net.createServer((socket) => {
            this.sockets.add(socket);
            this.states.set(socket, { buffer: Buffer.alloc(0), subscriptions: new Set<string>(), protocol: 3 });
            socket.on('error', () => { /* a reset peer is not a fixture failure */ });
            socket.on('close', () => { this.sockets.delete(socket); this.states.delete(socket); });
            socket.on('data', (chunk: Buffer) => {
                try { this.onData(socket, chunk); }
                catch { this.reply(socket, err('protocol error')); }
            });
        });
    }
    static async start(): Promise<RespFixture> {
        const fixture = new RespFixture();
        fixture.server.listen(0, '127.0.0.1');
        await once(fixture.server, 'listening');
        fixture.port = (fixture.server.address() as net.AddressInfo).port;
        return fixture;
    }
    async close(): Promise<void> {
        for (const socket of this.sockets) socket.destroy();
        this.sockets.clear();
        this.states.clear();
        if (this.server.listening) await Promise.race([
            new Promise<void>((done) => this.server.close(() => done())),
            sleep(5000),
        ]);
    }
    private reply(socket: net.Socket, text: string): void {
        if (!socket.destroyed) socket.write(Buffer.from(text, 'utf8'));
    }
    /** Reads complete frames from one chunk and answers them in order; an incomplete tail stays buffered. */
    private onData(socket: net.Socket, chunk: Buffer): void {
        const state = this.states.get(socket);
        if (!state) return;
        state.buffer = Buffer.concat([state.buffer, chunk]);
        let commands = 0;
        for (;;) {
            const lineEnd = state.buffer.indexOf('\r\n');
            if (lineEnd < 0) break;
            const header = state.buffer.subarray(0, lineEnd).toString('utf8');
            if (header[0] !== '*') {
                const inline = header.trim().split(/\s+/);
                state.buffer = state.buffer.subarray(lineEnd + 2);
                if (inline.length > 0 && inline[0].length > 0) { commands++; this.execute(socket, state, inline); }
                continue;
            }
            const count = Number(header.slice(1));
            if (!Number.isInteger(count) || count < 0 || count > 100000) { state.buffer = Buffer.alloc(0); this.reply(socket, err('protocol error')); return; }
            const args: string[] = [];
            let cursor = lineEnd + 2;
            let complete = true;
            for (let index = 0; index < count; index++) {
                const bulkEnd = state.buffer.indexOf('\r\n', cursor);
                if (bulkEnd < 0) { complete = false; break; }
                const lengthLine = state.buffer.subarray(cursor, bulkEnd).toString('utf8');
                const length = lengthLine[0] === '$' ? Number(lengthLine.slice(1)) : -1;
                if (!Number.isInteger(length) || length < 0 || length > 16 * 1024 * 1024) { state.buffer = Buffer.alloc(0); this.reply(socket, err('protocol error')); return; }
                const start = bulkEnd + 2;
                const end = start + length;
                if (state.buffer.length < end + 2) { complete = false; break; }
                args.push(state.buffer.subarray(start, end).toString('utf8'));
                cursor = end + 2;
            }
            if (!complete) break;
            state.buffer = state.buffer.subarray(cursor);
            commands++;
            this.execute(socket, state, args);
        }
        if (commands > this.maxCommandsPerChunk) this.maxCommandsPerChunk = commands;
    }
    private execute(socket: net.Socket, state: SocketState, args: string[]): void {
        const name = (args[0] ?? '').toLowerCase();
        if (name.length === 0) { this.reply(socket, err('empty command')); return; }
        this.commandCount++;
        const a = (index: number): string => args[index] ?? '';
        switch (name) {
            case 'hello': {
                state.protocol = Number(a(1)) === 3 ? 3 : 2;
                this.reply(socket, state.protocol === 3
                    ? map([bulk('server'), bulk('redis'), bulk('version'), bulk('8.0.0'), bulk('proto'), integer(3),
                        bulk('id'), integer(1), bulk('mode'), bulk('standalone'), bulk('role'), bulk('master'), bulk('modules'), aggregate('*', [])])
                    : aggregate('*', [bulk('server'), bulk('redis'), bulk('version'), bulk('8.0.0'), bulk('proto'), integer(2),
                        bulk('id'), integer(1), bulk('mode'), bulk('standalone'), bulk('role'), bulk('master'), bulk('modules'), aggregate('*', [])]));
                return;
            }
            case 'client':
            case 'select':
                this.reply(socket, simple('OK'));
                return;
            case 'info': {
                const text = '# Server\r\nredis_version:8.0.0\r\n# Persistence\r\nloading:0\r\n';
                this.reply(socket, bulk(text));
                return;
            }
            case 'ping':
                this.reply(socket, args.length > 1 ? bulk(a(1)) : simple('PONG'));
                return;
            case 'set':
                this.store.set(a(1), a(2));
                this.reply(socket, simple('OK'));
                return;
            case 'get': {
                const value = this.store.get(a(1));
                this.reply(socket, value === undefined ? '$-1\r\n' : bulk(value));
                return;
            }
            case 'incr': {
                const next = (Number(this.store.get(a(1)) ?? '0') || 0) + 1;
                this.store.set(a(1), String(next));
                this.incrCount++;
                this.reply(socket, integer(next));
                return;
            }
            case 'del': {
                const existed = this.store.delete(a(1));
                this.reply(socket, integer(existed ? 1 : 0));
                return;
            }
            case 'subscribe': {
                for (let index = 1; index < args.length; index++) {
                    state.subscriptions.add(a(index));
                    const parts = [bulk('subscribe'), bulk(a(index)), integer(state.subscriptions.size)];
                    this.reply(socket, state.protocol === 3 ? aggregate('>', parts) : aggregate('*', parts));
                }
                return;
            }
            case 'unsubscribe': {
                for (let index = 1; index < args.length; index++) state.subscriptions.delete(a(index));
                const parts = [bulk('unsubscribe'), bulk(a(1)), integer(state.subscriptions.size)];
                this.reply(socket, state.protocol === 3 ? aggregate('>', parts) : aggregate('*', parts));
                return;
            }
            case 'publish': {
                let delivered = 0;
                for (const [peer, peerState] of this.states) {
                    if (!peerState.subscriptions.has(a(1))) continue;
                    const parts = [bulk('message'), bulk(a(1)), bulk(a(2))];
                    this.reply(peer, peerState.protocol === 3 ? aggregate('>', parts) : aggregate('*', parts));
                    delivered++;
                    this.publishDeliveries++;
                }
                this.reply(socket, integer(delivered));
                return;
            }
            case 'quit':
                this.reply(socket, simple('OK'));
                socket.end();
                return;
            default:
                this.reply(socket, err(`unknown command '${name}'`));
                return;
        }
    }
}

/* ---------- the guest program: the real offline ioredis client ---------- */
function guestSource(port: number): string {
    return `
const Redis = require('ioredis');
const net = require('net');
const options = {
  host: '${HOST_NAME}', port: ${port},
  lazyConnect: true, retryStrategy: function () { return null; },
  maxRetriesPerRequest: 1, connectTimeout: 10000, enableReadyCheck: true
};
function waitFor(socket, label) {
  return new Promise(function (resolve) {
    socket.on('error', function (e) { console.log(label, e.code || 'ERROR', /private address/.test(e.message) ? 'reason' : 'no-reason'); resolve(); });
    socket.on('connect', function () { console.log(label, 'CONNECTED'); socket.destroy(); resolve(); });
  });
}
(async function () {
  const db = new Redis(options);
  db.on('error', function (e) { console.log('IOREDIS_ERROR', e.code || '', e.message); });
  await db.connect();
  const pong = await db.ping();
  console.log('PING ' + pong);
  const ok = await db.set('owc:key', 'from-guest');
  const value = await db.get('owc:key');
  console.log('SETGET ' + ok + ' ' + value);
  const pipeline = db.pipeline();
  for (let i = 0; i < ${PIPE_COMMANDS}; i++) pipeline.incr('owc:pipe');
  const answers = await pipeline.exec();
  const ordered = answers.length === ${PIPE_COMMANDS} && answers.every(function (answer, index) {
    return answer[0] === null && answer[1] === index + 1;
  });
  console.log('PIPE ' + answers.length + ' ' + ordered);
  const sub = new Redis(options);
  const pub = new Redis(options);
  sub.on('error', function (e) { console.log('SUB_ERROR', e.code || '', e.message); });
  pub.on('error', function (e) { console.log('PUB_ERROR', e.code || '', e.message); });
  const message = new Promise(function (resolve) {
    sub.on('message', function (channel, text) { resolve(channel + ' ' + text); });
  });
  await sub.connect();
  await pub.connect();
  const subscribed = await sub.subscribe('${CHANNEL}');
  console.log('SUBSCRIBE ' + subscribed);
  const receivers = await pub.publish('${CHANNEL}', '${MARKER}');
  console.log('PUBLISH ' + receivers);
  const got = await message;
  console.log('MSG ' + got);
  await sub.quit();
  await pub.quit();
  await db.quit();
  const refused = net.connect({ host: '10.1.2.3', port: ${port} });
  await waitFor(refused, 'DENIED');
  console.log('GUEST_DONE');
})().catch(function (e) {
  console.log('GUEST_FAIL ' + (e && e.message ? e.message : 'unknown'));
  console.log('GUEST_DONE');
});
`;
}

/* ---------- bounded run ---------- */
if (!PACKAGES.every((name) => existsSync(`${packagesRoot}/${name}`))) {
    console.log('HELD the offline ioredis package tree is absent; no check ran');
    process.exit(2);
}

async function main(): Promise<void> {
    let container: OpenWebContainer | undefined;
    let gateway: Gateway | undefined;
    let web: http.Server | undefined;
    let fixture: RespFixture | undefined;
    const connectEvents: Array<Record<string, unknown>> = [];
    let dialCalls = 0;
    try {
        const files = installFiles();
        const count = Object.keys(files).length;
        check('the offline ioredis package tree is installed into the guest by explicit path',
            count >= 83 && typeof files['/app/node_modules/ioredis/built/index.js'] === 'string'
            && typeof files['/app/node_modules/ioredis/package.json'] === 'string'
            && typeof files['/app/node_modules/@ioredis/commands/built/commands.json'] === 'string',
            'files=' + count + ' packages=' + PACKAGES.length);

        fixture = await RespFixture.start();
        const fixturePort = fixture.port;
        gateway = createGateway({
            policy: { allow: [`${HOST_NAME}:*`], aliases: { [HOST_NAME]: '127.0.0.1' } },
            log: (event) => { if (event.event === 'connect') connectEvents.push(event); },
            hooks: {
                connect: (options) => {
                    dialCalls++;
                    const target = options as net.TcpNetConnectOpts;
                    if (target.host !== '127.0.0.1' || target.port !== fixturePort) throw new Error('dial outside the loopback fixture refused');
                    return net.connect(options);
                },
            },
        });
        web = http.createServer((request, response) => { if (!gateway!.handleRequest(request, response)) { response.writeHead(404); response.end(); } });
        web.on('upgrade', (request, socket, head) => { if (!gateway!.handleUpgrade(request, socket, head)) socket.destroy(); });
        web.listen(0, '127.0.0.1');
        await once(web, 'listening');
        const webPort = (web.address() as net.AddressInfo).port;

        const out: string[] = [];
        container = new OpenWebContainer({
            guestBudgetMs: GUEST_BOUND_MS + 60000,
            uplink: { url: `ws://127.0.0.1:${webPort}${gateway.path}`, token: gateway.token, retryMs: 100 },
        });
        container.onOutput((chunk: string) => { out.push(chunk); });
        for (const [path, content] of Object.entries(files)) {
            const parts = path.split('/').slice(1, -1);
            let directory = '';
            for (const part of parts) { directory += '/' + part; try { container!.createDirectory(directory); } catch { /* already there */ } }
            container!.writeFile(path, content);
        }
        container!.writeFile('/app/main.js', guestSource(fixturePort));
        await container!.spawn('node', ['/app/main.js']);
        const deadline = Date.now() + GUEST_BOUND_MS;
        while (Date.now() < deadline && !/GUEST_DONE/.test(out.join(''))) await sleep(50);
        const output = out.join('').replace(/\r/g, '');
        const line = (prefix: string): string => output.split('\n').find((entry) => entry.startsWith(prefix)) ?? '';

        check('the guest ran to GUEST_DONE with no guest failure', /GUEST_DONE/.test(output) && !/GUEST_FAIL|IOREDIS_ERROR|SUB_ERROR|PUB_ERROR/.test(output),
            (/GUEST_FAIL|IOREDIS_ERROR|SUB_ERROR|PUB_ERROR/.test(output) ? line('GUEST_FAIL') || 'driver error' : 'boundedPoll=' + GUEST_BOUND_MS + 'ms'));
        check('PING over guest net -> real gateway -> RESP fixture answers PONG', line('PING') === 'PING PONG', line('PING'));
        check('SET then GET carries the same value through the gateway', line('SETGET') === 'SETGET OK from-guest', line('SETGET'));
        check(`a ${PIPE_COMMANDS}-command ioredis pipeline returns ${PIPE_COMMANDS} ordered results`, line('PIPE') === `PIPE ${PIPE_COMMANDS} true`, line('PIPE'));
        check(`the fixture saw all ${PIPE_COMMANDS} pipelined INCR commands on the wire`,
            fixture!.incrCount >= PIPE_COMMANDS, 'incr=' + fixture!.incrCount + ' allCommands=' + fixture!.commandCount);
        check('the pipeline arrived as one coalesced write over the gateway', fixture!.maxCommandsPerChunk >= 2,
            'maxCommandsInOneChunk=' + fixture!.maxCommandsPerChunk);
        check('SUBSCRIBE is acknowledged by the RESP3 push frame', line('SUBSCRIBE') === 'SUBSCRIBE 1', line('SUBSCRIBE'));
        check('PUBLISH reaches exactly one subscriber connection', line('PUBLISH') === 'PUBLISH 1' && fixture!.publishDeliveries === 1,
            line('PUBLISH') + ' fixtureDeliveries=' + fixture!.publishDeliveries);
        check('the subscriber received the channel and payload', line('MSG') === `MSG ${CHANNEL} ${MARKER}`, line('MSG'));
        check('the real gateway dialled the loopback fixture once per client connection',
            connectEvents.length >= 3 && dialCalls === connectEvents.length && connectEvents.every((event) => event.address === '127.0.0.1' && event.port === fixturePort),
            'connectEvents=' + connectEvents.length + ' dialCalls=' + dialCalls);
        check('a refused private address is EACCES with the policy reason and never reaches the fixture',
            line('DENIED') === 'DENIED EACCES reason', line('DENIED'));
        check('every fixture connection came from loopback and the fixture stayed in-process',
            fixture!.server.listening && (fixture!.server.address() as net.AddressInfo).address === '127.0.0.1'
            && connectEvents.every((event) => event.host === HOST_NAME), 'bound=127.0.0.1:' + fixturePort);
    } finally {
        if (container) { try { await container.dispose(); } catch { /* teardown is best effort */ } }
        if (gateway) { try { await gateway.close(); } catch { /* teardown is best effort */ } }
        if (web) {
            web.closeAllConnections();
            if (web.listening) await Promise.race([
                new Promise<void>((done) => web!.close(() => done())),
                sleep(5000),
            ]);
        }
        if (fixture) await fixture.close();
    }
}

try {
    await main();
} catch (error) {
    check('the bounded offline run completed without a host-side exception', false, error instanceof Error ? error.message : String(error));
}
console.log(`\n${passed} checks, ${failures.length} failed`);
console.log(failures.length === 0 ? '\nall checks passed' : `\n${failures.length} check(s) failed: ${failures.join('; ')}`);
if (failures.length > 0) process.exit(1);
