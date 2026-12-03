# Validation witnesses

Literal outputs read from the single fixed revision that was published. No token, credential,
environment value or personal detail appears here. These are per-run logs, not a claim that a
check exists: the suites themselves are in `packages/core/scripts/` and
`packages/gateway/scripts/`, and their floors are in `scripts/check-uplink-gate.mjs`.

## W1 — `node scripts/check-uplink-gate.mjs` (packages/core, 14 suites)

Default (offline):

```
PASS uplink-protocol exit=0
PASS ca-roots exit=0
PASS check-gateway exit=0 pass=202 (floor 202) fail=0 held=0
PASS check-wire exit=0 pass=60 (floor 60) fail=0 held=0
PASS check-inbound exit=0 pass=32 (floor 32) fail=0 held=0
PASS check-gateway-fetch exit=0 pass=28 (floor 28) fail=0 held=0
PASS check-gateway-fixes exit=0 pass=34 (floor 34) fail=0 held=0
PASS check-uplink exit=0 pass=16 (floor 16) fail=0 held=0
PASS check-uplink-guest exit=0 pass=18 (floor 18) fail=0 held=0
PASS check-uplink-inbound exit=0 pass=49 (floor 49) fail=0 held=0
PASS check-uplink-fixes exit=0 pass=17 (floor 17) fail=0 held=0
PASS check-container-bridge exit=0 pass=7 (floor 7) fail=0 held=0
PASS check-gateway-fetch-bounds exit=0 pass=6 (floor 6) fail=0 held=0
PASS check-uplink-tls exit=0 pass=9 (floor 9) fail=0 held=0
uplink gate: 14 suites, 0 failed, 0 held
all uplink checks ran and passed
```

With `OWC_LIVE=1`, the same run printed `check-uplink-tls exit=0 pass=10 (floor 10)` and
`uplink gate: 14 suites, 0 failed, 0 held`. A `PATH` prefixed with a fake `openssl` that exits
127 made `check-uplink-tls` print `CHECK FAIL openssl can make the TLS check fixture`, exit 1,
and the gate exit 1 with `FAIL check-uplink-tls exit=1 pass=0 (floor 9) fail=1 held=0`.

## W2 — real Chrome on :5173 (the rebuilt fixed bundle)

```
GATEWAY_BADGE True
ROOTS 145
PG_OK [{"two":2,"n":4}]
REDIS_OK from-chrome
DENIED EACCES connect EACCES 10.1.2.3:5432 (10.1.2.3 is a private address and no allow rule covers 10.1.2.3:5432)
TLS_OK true TLSv1.3
REST_OK 200 REST_GATEWAY_OK
BROWSER_ROUTE_FAIL ENOTFOUND fetch failed
GUEST_SERVER True
EXPOSURE_HREFS ["http://up7sx6hjqtezyviw.localhost:5173/"]
HOST_TO_EXPOSURE status= 200 body= EXPOSED_FROM_GUEST host= up7sx6hjqtezyviw.localhost:5173
EXPOSURE_HOST_CONTROL_INFO status= 421 body=
DONE
```

`BROWSER_ROUTE_FAIL` is the control: without the forced gateway signal the same URL fails with
`ENOTFOUND`, so `REST_OK` is not the browser fetch path succeeding.

A second clean full run on the same revision, after the gateway process had been restarted with
a fresh token (:5173, Vite pid 10882), printed the same set of markers:

```
GATEWAY_BADGE True
ROOTS 145
PG_OK [{"two":2,"n":4}]
REDIS_OK from-chrome
DENIED EACCES connect EACCES 10.1.2.3:5432 (10.1.2.3 is a private address and no allow rule covers 10.1.2.3:5432)
TLS_OK true TLSv1.3
REST_OK 200 REST_GATEWAY_OK
BROWSER_ROUTE_FAIL ENOTFOUND fetch failed
GUEST_SERVER True
EXPOSURE_HREFS ["http://tjes7a2u443hkgo4.localhost:5173/"]
HOST_TO_EXPOSURE status= 200 body= EXPOSED_FROM_GUEST host= tjes7a2u443hkgo4.localhost:5173
EXPOSURE_HOST_CONTROL_INFO status= 421 body=
DONE
```

A separate browser token-rotation run is PARTIAL, not a witness of a page surviving a gateway
restart: it printed `NO_RELOAD_MARKER T3_NO_RELOAD_MARKER`,
`INFO_AFTER_RESTART True` and `GATEWAY_BADGE_AFTER_RESTART True`, but the subsequent
`tcp-after-rotated-token` step returned no `TCP_OK`/`TCP_FAIL` within its 180 s bound, and a
later probe of that tab found `marker: null` (the Vite HMR reload had replaced the page). No
browser page reload after a gateway restart is claimed; the full-container T3 evidence is W3.

## W3 — `tsx scripts/check-container-bridge.mts` (Node-hosted container)

```
CHECK PASS full container: the guest HTTP server started
CHECK PASS full container: EXPOSE returned a gateway-minted http URL
CHECK PASS full container: a host-side request reaches the guest server -- 200 BRIDGE_FROM_GUEST:...
CHECK PASS full container: the guest sees the exposure Host name
CHECK PASS full container: control routes stay refused on the exposure Host -- 421
CHECK PASS T3: the same container re-EXPOSEs after the gateway restart
CHECK PASS T3: a host request reaches the guest through the NEW token -- 200 BRIDGE_FROM_GUEST:...
```

The gateway in W3 was replaced between the first and second EXPOSE with a different token; the
same `OpenWebContainer` reconnected through `configureGateway` without being recreated. This is a
Node-hosted container witness, NOT a browser page surviving a gateway restart without a reload.

## W4 / W5 — types and bundles

`tsc --noEmit` for `packages/gateway`, `packages/core`, `packages/api`,
`apps/playground/tsconfig.app.json` and `apps/playground/tsconfig.node.json` printed no errors.
From one revision: `BUILD_TARGET=worker tsup` then `tsup` produced `dist/worker.global.js`
(13.25 MB), `dist/index.js` and `dist/worker-code.js`; `dist/worker.global.js` contains exactly
one `function settleIO(` and carries `CONTROL_TIMEOUT_MS`, `MAX_FETCH_BODY_BYTES` and
`inboundHigh`. `node scripts/build-uplink-protocol.mjs --check` printed
`uplink protocol copy is current`; `node scripts/build-ca-roots.mjs --check` printed
`ca roots are current (145 roots, Node v24.15.0)`.

## W6 / W7 / W8

W6 is the shadowed-openssl mutation in W1. W7 is a grep over the docs for present-tense
streaming claims, `five measured`, forced `OWC_LIVE` and phantom `FETCH` claims; the corrected
files are in this commit. W8 is a byte comparison of every published blob against this tree,
performed immediately after the single commit was created.

## Swarm runs (in-repo record)

Two adversarial verification swarms plus the recursive implementation/research parents ran on frozen trees:

- `wf_fdd3c8ba-0d7` (first recursive cell), `wf_ff9dd1bd-746` (parent research: STOPPED after 8 orient lanes
  and 56 nested-cell votes; its judge panel got 2 of 3 approaches and its discovery rounds and completeness
  critic did NOT run). `wf_f2659e76-3a4` (implementation: STOPPED after 5 writers and 30 refuters; its critic
  did NOT run and the page wiring was finished by the main thread.
- `wf_691eaaf5-9a2`: 6/6 lanes, 43 agents, 11 confirmed claims, 1 killed, 0 unverified. All 11 were fixed
  forward and guarded by three new regression suites.
- `wf_903c0fc0-9f5`: 6/6 lanes, 49 agents, 13 confirmed claims, 1 killed, 0 unverified. All 13 were fixed
  forward; the killed claim (stale `protocol.ts:NNN` anchors) was re-pinned anyway. Neither parent's
  judge/discovery/critic phases ran in full; no swarm is claimed exhaustive.

## Not witnessed here

A hidden or throttled browser tab, two concurrent browser tabs sharing one gateway, a
production `vite build`, a browser-driven WebSocket `101` upgrade, a raw-TCP bridge port in a
browser, streaming request or response bodies (the `FETCH`/`FETCH_HEAD` frames are RESERVED
and NOT IMPLEMENTED; the buffered endpoint is unary), a browser page surviving a gateway
restart without a reload, TLS 1.2, UDP, a driver other than `pg`/`ioredis`, the QuickJS ALS
invariant (Next 16 dev/prerender), Fast Refresh `/_next/hmr`, the dev `Date.now()` prerender
error, `next build` with Tailwind pieces, and the >=95% corpus gate. See
[known-limitations.md](known-limitations.md).
