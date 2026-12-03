# Connecting to external databases

A container in a browser tab has no sockets of its own, so out of the box a program in it can reach other programs **in the container** and (through page-level `fetch`) servers that allow cross-origin requests, and nothing else. A **gateway** gives it the rest: real TCP connections and name lookups, carried over one WebSocket to a Node process that does the dialling. With it, the ordinary Node drivers connect to Postgres, Redis and NATS, unmodified, and so should other TCP clients whose server accepts TLS 1.3 or no TLS.

```
 container (QuickJS in a worker)              gateway (Node, on the machine that serves the page)
 pg / ioredis / nats / your net.connect  ->   one WebSocket  ->  policy, DNS, real TCP socket  ->  the database
 TLS runs HERE (the gateway sees ciphertext)
```

## Turn it on

The playground's Vite server hosts the gateway, and it is **off** until you ask:

```
OWC_GATEWAY=1 pnpm dev                                  # public destinations only
OWC_GATEWAY=1 OWC_GATEWAY_ALLOW_HOST=5432,6379 pnpm dev # ... and ports 5432 and 6379 of THIS machine
```

Inside the container, `localhost` and `127.0.0.1` are the **container's own** loopback. A database on your machine is reached by the name `host.docker.internal` (also `host.owc.internal`):

```js
const { Client } = require('pg');
(async () => {
  const db = new Client({ host: 'host.docker.internal', port: 5432, user: 'postgres', database: 'postgres' });
  await db.connect();
  console.log((await db.query('select 1 + 1 as two')).rows);
  await db.end();
})();
```

(`http`, `https` and `fetch` to `host.docker.internal` do **not** work: they still use the browser's `fetch`, see [Not there yet](#not-there-yet). Only `net` and `tls` clients, which is what database drivers are, go through the gateway.)

To use a hosted database, give its host name as usual (`db.example.com:5432`); no setting is needed, public addresses are reachable by default.

### Who may be reached

| setting | opens |
| --- | --- |
| nothing | every public address (not the ports in `denyPorts`, default 25) |
| `OWC_GATEWAY_ALLOW_HOST=5432,6379` | those ports on this machine, as `host.docker.internal` |
| `OWC_GATEWAY_ALLOW=10.0.0.0/8:5432,db.corp.example:3306` | other private destinations (rules are separated by commas): `host:port`, `*.suffix:port`, `1.2.3.4:port`, `10.0.0.0/8:port`, `[::1]:port`; ports of one rule are a range `5400-5500` or a list with `+`: `host:22+2222`. A malformed rule (an empty prefix length, a bare number) stops the server at start-up |
| `...:3306@10.0.0.0/8` | pins a name rule to the range it must resolve into (a DNS answer that points elsewhere is refused) |
| `OWC_GATEWAY_DENY=rule` | refuses a destination whatever else says |

Cloud metadata addresses (`169.254.169.254` and its relatives), multicast, link-local and reserved ranges are **never** reachable, and the gateway's own web server port is refused on loopback. The decision is made on the addresses a name resolved to, in every spelling (`::ffff:7f00:1`, NAT64, 6to4 are unwrapped), and the connection goes to the address that was judged, not to the name again.

Other variables: `OWC_GATEWAY_ALLOWED_HOSTS` (Host names served besides `localhost`), `OWC_GATEWAY_ALLOWED_ORIGINS` (other page origins), `OWC_GATEWAY_TOKEN` (a fixed token; default a new random one per start).

### Where it can run

- **The playground's dev server** (`vite`, `vite preview`): `owcGateway()` from `packages/gateway/src/vite.ts`, already in `apps/playground/vite.config.ts`.
- **A standalone host**: `pnpm --filter @open-web-container/gateway build && node packages/gateway/dist/cli.js --static apps/playground/dist --port 8787 --allow-host 5432` (the `owc-gateway` command exists once the package is installed from a build) serves a built playground with the cross-origin-isolation headers the container needs and the gateway on the same origin. A non-loopback `--host` needs `--allowed-host <name>`, `--allow-remote` and **authentication in front of it** (see below); `--shared` is for a gateway several people use.
- **Your own server**: `createGateway(options)` returns `handleRequest` and `handleUpgrade` to mount on any `http.Server`.

An embedder passes the gateway to the container: `new ContainerManager({ uplink: () => discoverGateway() })` (the page asks its own server) or `uplink: { url: 'wss://host/__owc/gateway', token }`; core's `OpenWebContainer` takes the same `uplink` option.

## What works

Checked against real servers on the machine (a real Postgres engine behind its wire protocol, Redis 8, NATS 2) from a container run in Node, through a real gateway: `pg` (queries, parameters, inserts), `ioredis` (commands, 200-command pipelines, a subscriber connection plus a publisher), `nats` (publish/subscribe). In **real Chrome**, on the playground with the gateway on, `npm install pg ioredis` in the container, a `pg` query and an `ioredis` set/get reached the machine's Postgres and Redis, a private address was refused with the policy's reason, and a TLS connection to a public host verified against the bundled roots. `net.connect` semantics match a real socket in what the checks exercise: `connect` events with the real peer address, `ECONNREFUSED` (-61), `ENOTFOUND` (-3008) with Node's text, `EACCES` (with the gateway's reason) for a refused destination, half-close, `end`/`close` order with no bytes lost at the end of a download, and flow control in both directions (a program that does not read stops the sender at a few MiB, the window plus the buffers of the sockets in between; `write()` returns `false` and `drain` follows when the wire is slower than the program). `ETIMEDOUT` and `EHOSTUNREACH` are mapped from the gateway's reasons but no check provokes them.

**TLS** runs in the container, end to end: the gateway only carries the bytes. The engine speaks TLS 1.3 and trusts the same 145 root certificates Node 24.15 ships (`tls.rootCertificates`), so `ssl: true` with a public CA verifies; a private CA is passed as `ca`. A plain connection upgraded in place works (checked with a server that answers a STARTTLS-style line and with Postgres's `SSLRequest`, which the test engine answers `N`; MySQL and SMTP were not run, and port 25 is refused by default). Name lookups, including `resolveSrv`/`resolveTxt` (for `mongodb+srv://`), go to the gateway's own resolver, so names DoH cannot know (a private zone) resolve; with no gateway they go to DNS-over-HTTPS as before.

## Security model

- **Who can talk to the gateway.** Only a connection from this machine is served (a server that listens beyond loopback, such as `vite --host`, refuses other machines unless `OWC_GATEWAY_ALLOW_REMOTE=1`: the Host header is the client's to choose, so it cannot be what keeps them out). Its Host must be one it serves (a DNS-rebinding page is refused), a browser's Origin must be the page's own, and the WebSocket carries a bearer token that a browser page of another origin is refused (`GET /__owc/gateway/info` checks Host, Origin and Sec-Fetch-Site). A program on this machine that sends no Origin can read the token from `/info`: the other users of a shared machine are not a boundary the gateway defends. The token is new at every start, so after the dev server restarts reload the page (Vite does it on its own; the standalone CLI does not), or set `OWC_GATEWAY_TOKEN` (at least 22 characters of A-Z a-z 0-9 and `-._~+`; base64url is fine, plain base64 is refused at start-up).
- **The code in the container is not trusted, but it is not kept out.** Every program in the container can use the gateway, and so can any page the container serves from the same origin (a preview). What it may reach is the policy above, nothing else. Turn the gateway on for projects you would run on your own machine.
- **The gateway sees ciphertext** for TLS connections, because TLS ends in the container. For a protocol that is not TLS (Redis without TLS, Postgres with `sslmode=disable`), the gateway, and anyone who runs it, sees the bytes. Do not point a container at a gateway run by someone else with such a connection.
- **Limits.** 16 sessions, 64 streams per session, 20 new connections per second (burst 40), 128 upstream sockets, 32 per destination address (a socket that is closing counts until it is gone, at most 3 s), 8 name lookups outstanding per session (counted by name, served round robin across sessions), a window of 256 KiB per stream and direction, 5 s per name lookup, 10 s per connect (a dual-stack name tries its next address after 250 ms, as Node does), and the WebSocket's own send queue is watched so a slow container slows the sockets instead of filling memory. All in `Limits` (`createGateway({ limits })`).
- **Name rules cover names; address rules cover addresses.** `OWC_GATEWAY_DENY=bad.example.com:*` refuses that name, not the address it points at: deny an address with a CIDR rule. A DNS answer is judged at every connect, and the per-destination cap counts the resolved address. Legacy spellings of an address (`2130706433`, `0x7f.1`, `127.1`) are refused as names. A lookup of `A` and `AAAA` records is filtered like a connect; other record types (`CNAME`, `MX`, `NS`, `SRV`, `TXT`, ...) are public DNS data and are returned as they are, so a name in a private zone of the operator's DNS shows its records to the container.
- **Do not put it on the internet as it is.** On loopback the page gets a token because only your machine can ask. A gateway reachable by others hands that token to whoever loads the page: put authentication in front (a reverse proxy, an SSO gateway), and run it with `OWC_GATEWAY_SHARED=1` (or `--shared`) so that no rule can open a private address and refusals do not describe your network.

## Not there yet

- **Servers in the container are not reachable from outside.** The inbound half (a host name or a bound port on the gateway host that reaches a server running in the tab, including WebSocket upgrades such as `/_next/hmr`) is designed, with its frames reserved in the protocol, and not built.
- **`http`, `https`, `fetch`, `ws` and the global `WebSocket` to other hosts still go through the browser's `fetch`**, with its CORS and forbidden-header rules. REST databases that allow browser origins (DynamoDB, Firestore REST, PlanetScale and others probed) work as before; ones that do not, and WebSocket clients to external hosts (`ws`, Neon's pool), need a gateway fetch proxy or a socket route that are not built.
- A single `write()` of more than 64 MiB fails `ENOBUFS` (host Node would buffer it); smaller writes wait for the wire.
- **UDP never leaves the container.**
- **TLS 1.2 is not implemented.** Servers that accept only TLS 1.2 (SQL Server through `tedious`, RDS PostgreSQL 12-15, Aurora MySQL v2, and some CDN-fronted hosts such as `registry.npmjs.org`) answer with `ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION`.
- **TLS is slow**: about 1 MB/s measured, because record crypto crosses the capability boundary as base64 (the bulk of the cost). Queries and small results are fine; bulk loads are not.
- TLS engine limits the audit found and this change did not touch: no cap on the size of a server's `Certificate` message (a 6.5 MB one stalls the container for about 15 s; Node refuses more than 100 KiB), no receive backpressure and no detection of a dead carrier on a TLS socket wrapped around another socket (`tls.connect({ socket })`, the STARTTLS shape), and `setDefaultCACertificates` takes its argument unvalidated. Revocation lists are refused (`crl` throws), not checked.
- Not exercised: `mysql2`, `mongodb`, `postgres.js` and `tedious` against real servers (they use the same `net`/`tls` surface and are expected to work), a Next.js app's database access, and hidden-tab behaviour (a throttled tab slows the gateway connection with it).

## When something fails

| you see | it means |
| --- | --- |
| `connect EACCES host:port (... no allow rule covers ...)` | the destination is refused by the policy; the text says why |
| `connect ENETUNREACH` | an address (or a name DoH knows) was dialled and there is no gateway (`OWC_GATEWAY=1` was not set, or the page was not served by a server that has one), or it is not reachable right now |
| `getaddrinfo ENOTFOUND host.docker.internal` | there is no gateway (that name exists only through it), or the call was `http`, `https` or `fetch`, which never use it |
| `getaddrinfo ENOTFOUND name` | the gateway's resolver does not know the name, or every address it has is refused |
| `connect ECONNREFUSED host.docker.internal:5432` | the gateway reached the machine and nothing listens on that port |
| `ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION` | the server accepts only TLS 1.2 |
| `UNABLE_TO_VERIFY_LEAF_SIGNATURE` | the server's certificate is not signed by a root the container trusts: pass the CA as `ca` |
| `ECONNRESET ... the connection to the gateway was lost` | the gateway went away; the next connect opens a new session, which needs the token the page has: after a restart of the server (new token) reload the page, or set `OWC_GATEWAY_TOKEN` |

## Checks

`pnpm check:gateway` (in `packages/gateway`: policy, access, wire protocol, limits) and `pnpm check:uplink` (in `packages/core`: the client, the whole guest path with backpressure both ways, TLS over the uplink; `OWC_LIVE=1` adds a public host) need no network except for `OWC_LIVE`.
