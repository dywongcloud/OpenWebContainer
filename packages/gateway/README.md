# @open-web-container/gateway

The host a browser-hosted OpenWebContainer reaches the network through: real TCP connections and name lookups, carried over one authenticated WebSocket to this Node process. With it a container runs `pg`, `ioredis`, `nats` and any other TCP client unmodified, and TLS stays end to end (the gateway sees ciphertext). Guide, policy language and limits: [docs/external-databases.md](../../docs/external-databases.md). Wire protocol: [src/protocol.ts](src/protocol.ts).

```ts
// vite.config.ts: the page's own dev server hosts it
import { owcGateway } from '@open-web-container/gateway/vite';
export default defineConfig({ plugins: [react(), owcGateway()] });
```

```sh
# or as its own server, which can also serve a built playground with the isolation headers it needs
pnpm --filter @open-web-container/gateway build
node packages/gateway/dist/cli.js --static apps/playground/dist --port 8787 --allow-host 5432,6379   # `owc-gateway` once installed from a build
```

```ts
// or inside your own http.Server
const gateway = createGateway({ policy: { allow: ['db.internal:5432'] } });
server.on('request', (req, res) => { if (!gateway.handleRequest(req, res)) next(req, res); });
server.on('upgrade', (req, socket, head) => { if (!gateway.handleUpgrade(req, socket, head)) socket.destroy(); });
```

Safe by default: public addresses only (cloud metadata, multicast, reserved and link-local are never reachable, nor are the gateway host's own addresses unless a rule opens them), only peers on this machine, loopback Host names only, the page's own origin only, a token only that origin is given. Open more with `policy.allow` / `OWC_GATEWAY_ALLOW*` and `access.allowedHosts` / `allowedOrigins`. Do not expose it beyond loopback without authentication in front of it (`--allow-remote`, and `--shared` for a gateway several people use).

`pnpm check:gateway` runs the policy, access and wire-protocol checks (no network needed).
