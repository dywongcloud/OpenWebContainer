# A resolvable hostname for a browser tab, through a virtual NIC

This example gives one browser tab a **virtual NIC**: an explicit, immutable value with its own
local addresses and names, plus an HTTP proxy bound to a hostname the **gateway** minted. The NIC
never invents a public name or URL. `packages/core/src/network/virtual/nic.ts` holds the
abstraction; `packages/core/src/network/virtual/hub.ts` and `packages/core/src/network/manager.ts`
only add one additive `attachNic` entry point each.

## The shape

- `createVirtualNic({ name, addresses, aliases? })` makes one NIC value. Its addresses must be
  loopback addresses of this container; there is no module-level registry and no global state.
- `lookupNicName(nic, name)` is pure and total: case-insensitive, one trailing dot accepted, and
  `undefined` for every unknown or malformed name. It returns the NIC's own address, and for the
  proxy host also the minted port/URL and the guest `targetPort`.
- `proxyNicFromExposed(nic, exposed)` returns a **new** NIC bound from the gateway's `Exposed`
  answer (host and URL copied verbatim, port and `targetPort` read from that answer). It refuses an
  answer that is not a well-formed http exposure or whose URL does not name the minted host.
- `bindProxyNic({ nic, uplink, targetPort, handlers })` is the same binding from
  `Uplink.expose(...)`: it sends only `{ kind: 'http', targetPort }` and reads the minted values
  from `UplinkExposure.info`. Callers that own the uplink capability directly use this; this
  example uses `container.expose(3100, 'http')` plus `proxyNicFromExposed` so the exposure stays on
  the container's own gateway session (the inbound relay is bound to that session's control stream).
- `attachNicToNetwork(network, nic)` registers the NIC's own names at its own address with
  `registerHost`, and marks the minted proxy host with `markGatewayName` (the gateway answers that
  name itself). It does **not** put the gateway-minted host into the local name table. There is no
  `unbind`: that table and the gateway-name set are append-only, so an unsubscribe could not be
  total and disjoint. The `UplinkExposure` capability stays explicit for the caller to `unexpose()`.
- Callers that never attach a NIC keep the existing name-table, address-folding, wildcard and
  bind/connect semantics exactly as they were.

## Run the live example

From `packages/core` (the tree's `node_modules` are symlinked, and `tsx` reads core's tsconfig from
this directory):

```sh
cd packages/core
./node_modules/.bin/tsx ../../examples/virtual-nic/live-nic.mts
```

What it does, in order:

1. Starts an in-process gateway on `127.0.0.1` with a random bearer token (`createGateway` mints
   it; the example never prints or stores a token, environment value or API key) and an
   `OpenWebContainer` whose uplink points at `ws://127.0.0.1:<port>/__owc/gateway`.
2. Writes `/app/server.js` and spawns `node /app/server.js`: a guest HTTP server on container port
   **3100** that answers `LIVE_NIC:<path>:<Host>`.
3. Calls `await container.expose(3100, 'http')`. Only `kind` and `targetPort` go out; the gateway
   mints the label, host, port and URL, e.g. `http://rpmcg2fw3hqra2sy.localhost:62135/`.
4. Creates the tab NIC (`browser-tab`, alias `tab`, address `127.0.0.1`), binds it with
   `proxyNicFromExposed(tab, exposed)` and attaches it through
   `container.networkManager.attachNic(nic)`.
5. Checks, offline and in-process, that `lookupNicName(nic, exposed.host)` gives the NIC's own
   address, the minted port, `targetPort: 3100`, and the minted URL.
6. Sends a **host-side** Node HTTP request to `127.0.0.1:<gatewayPort>` with
   `Host: <label>.localhost:<gatewayPort>` and path `/ping`, witnessed as
   `200 LIVE_NIC:/ping:<label>.localhost:<gatewayPort>`. This proves the exposure route, but it is
   **not** a browser-tab request.
7. Prints the exact browser steps below. Without `--hold` it then disposes the container, gateway
   and server; with `--hold` it stays alive until Ctrl-C so a browser tab can use the exposure
   (which is valid only for that gateway session).

To actually make the browser request, run the example with `--hold`:

```sh
cd packages/core
./node_modules/.bin/tsx ../../examples/virtual-nic/live-nic.mts --hold
```

Leave it running, copy the printed URL into Chrome, then press Ctrl-C in the example's terminal.

Green output ends with `all checks passed`; any failed named check exits nonzero.

## The browser-tab step

A real browser call cannot be run offline in this environment: this lane did not drive Chrome, and
no real-Chrome witness is claimed. With the `--hold` example running in one terminal, use a Chrome
tab on the same machine. Chrome resolves `*.localhost` to the loopback itself, so `<label>.localhost` is a resolvable hostname for
that tab; the request's `Host` header selects the gateway's exposure. Paste the printed URL, e.g.:

```js
// 1. Navigate the tab (DevTools > Network shows this request to the resolvable hostname):
const url = 'http://rpmcg2fw3hqra2sy.localhost:62135/'; // replace with the printed URL
window.location.assign(url);

// 2. After navigation, in THAT page's console (now the same origin as the exposure):
const response = await fetch(new URL('/ping', url));
console.log(response.status, await response.text());
// -> 200 LIVE_NIC:/ping:rpmcg2fw3hqra2sy.localhost:62135
```

Do not `fetch` that URL from `http://localhost:5173`: it is a different origin, and the gateway
sets no CORS headers. Navigation, or a same-origin fetch once the tab is on the exposure's origin,
is the browser-side request.

For the playground at `:5173`, the same flow is: start a guest server on a port, call
`container.expose(port, 'http')` from the app, bind the NIC from the returned `Exposed`, then
navigate a tab to the returned `exposure.url`.

## Bounded offline check

No network, no browser, no gateway process and no secrets:

```sh
cd packages/core
./node_modules/.bin/tsx scripts/check-virtual-nic.mts
node scripts/build-uplink-protocol.mjs --check
```

The first suite uses in-memory uplink/exposure capabilities and gateway-shaped literals. It covers
case-insensitive/trailing-dot name resolution, that a NIC never invents a gateway hostname or URL,
that the proxy binds to the NIC's own address and minted port with the exposure's `targetPort`, that
a second NIC with disjoint state contaminates nothing, that unregistered/unknown names are
`undefined`, that `markGatewayName` is applied to the minted host, and that wildcard/loopback binds,
`EADDRINUSE`, loopback name folding and `NetworkManager.attachNic` keep the existing semantics.
