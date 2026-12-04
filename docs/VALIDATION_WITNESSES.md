# Validation witnesses

W1, W11 and W12 quote WHOLE lines verbatim from the named `verify/*.log` files. W2, W3, W9 and
W10 are ABRIDGED composites of earlier-session browser/driver logs: timestamps, gateway-minted
URLs and host suffixes are shortened for readability, and `...` marks an elision. They are
per-run summaries, not literal transcripts. No token, credential, environment value or personal
detail appears here. Some runs predate the final published revision; each section says which tree
it came from. The final revision's own gate, typechecks, A/B, hardening checks and browser
re-witness are recorded in W1 and W11/W12. The suites themselves are in
`packages/core/scripts/` and `packages/gateway/scripts/`; their floors are in
`scripts/check-uplink-gate.mjs`.

## W1 — `node scripts/check-uplink-gate.mjs` (packages/core, 17 suites)

Verbatim, complete stdout of one default (offline) run, `verify/tls-final-gate.log`. The `OWC_LIVE=1`
and shadowed-openssl paragraphs below name their own runs. Default (offline):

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
PASS check-tls-throughput exit=0 pass=15 (floor 15) fail=0 held=0
PASS check-tls-bridge-bound exit=0 pass=2 (floor 2) fail=0 held=0
PASS check-tls-fallback exit=0 pass=3 (floor 3) fail=0 held=0
uplink gate: 17 suites, 0 failed, 0 held
all uplink checks ran and passed
```

With `OWC_LIVE=1` the gate is green: `check-uplink-tls` passes 10 checks against floor 10
and the gate reports 17 suites with 0 failed, 0 held. Verbatim, whole lines from
`verify/tls-final-gate-live.log`:

```
PASS check-uplink-tls exit=0 pass=10 (floor 10) fail=0 held=0
uplink gate: 17 suites, 0 failed, 0 held
```

A `PATH` prefixed with a fake `openssl` that exits 127 makes `check-uplink-tls` print
`CHECK FAIL openssl can make the TLS check fixture` and the gate fail. Verbatim, whole lines
from `verify/tls-final-gate-shadowed.log`:

```
FAIL check-uplink-tls exit=1 pass=0 (floor 9) fail=1 held=0
FAIL check-tls-throughput exit=1 pass=14 (floor 15) fail=0 held=0
uplink gate: 17 suites, 2 failed, 0 held
```

A missing prerequisite is still a failing suite, never a silent pass.

## W2 — real Chrome on :5173 (the fixed tree, before the workspace-link correction)

The W2 and W8 runs below used the published playground/API sources but an OLDER core worker
bundle: two absolute workspace links under `apps/playground/node_modules` and
`packages/api/node_modules` still pointed at the pre-swarm `impl` checkout. An adversarial
refuter found this after publication. The published source bytes were NOT changed (W8's 51-file
blob comparison passed), but the browser worker lacked `CONTROL_TIMEOUT_MS`,
`MAX_FETCH_BODY_BYTES`, `inboundHigh`, `openingGeneration` and `reconnectSeq` and still carried
`inboundIds`. W9 and W10 are the re-runs on the corrected, published bundle; they are the
browser witnesses to cite. Nothing here is a claim about a clean published build.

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
later probe of that tab found `marker: null`. Restarting the Vite process that hosts the
published `owcGateway` plugin always replaces the page: Vite injects `/@vite/client` even with
`server.hmr: false`, and that client reloads on "server connection lost". Two further bounded
runs confirmed this (`MARKER_AT_END None`, no post-restart query). W10 is the route that DOES
hold: restart only the standalone gateway process.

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
Node-hosted container witness; the bounded browser no-reload witness is W10, not W3.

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
files are in this commit. W8 is a byte comparison of the 51 blobs of the feature commit
`eac404a928bb` against the tested tree, performed immediately after that commit was created;
the `closes/*.txt` commits that follow it add only gm row-close records.

## W9 — the corrected published bundle, full real-Chrome witness

An adversarial refuter found the two stale workspace links described in W2. Both were repointed
at the published `final` packages, Vite was restarted with `--force`, and `require.resolve` of
`@open-web-container/core/worker-code` from `packages/api` returned
`final/packages/core/dist/worker-code.cjs` (14,185,719 bytes, with `CONTROL_TIMEOUT_MS=2`,
`MAX_FETCH_BODY_BYTES=2`, `inboundHigh=7`, `reconnectSeq=4`, `inboundIds=0`). Vite's `/@fs/`
response for that module carried the same markers. The full witness was then re-run on the
published Vite config:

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
EXPOSURE_HREFS ["http://g7pr7yq55ntr6yc2.localhost:5173/"]
HOST_TO_EXPOSURE status= 200 body= EXPOSED_FROM_GUEST host= g7pr7yq55ntr6yc2.localhost:5173
EXPOSURE_HOST_CONTROL_INFO status= 421 body=
DONE
```

## W10 — gateway-only restart (bounded, harness-only page origin)

`owc-gateway` can run as its OWN process instead of a Vite plugin. A harness-only Vite config
(not part of the published tree) disabled HMR, removed the plugin and proxied
`/__owc/gateway` to a standalone CLI gateway on `127.0.0.1:8877`. Only that gateway process
was killed and restarted; Vite's pid stayed `41924`. The two RESP PING commands carry distinct
markers, so the second `AFTER_PONG` cannot be a replay of the first:

```
MARKER_SET T3_FINAL_MARKER BADGE True
BEFORE_PONG +PONG
GATEWAY_OLD_PID 91490 VITE_PID_UNCHANGED 41924
GATEWAY_NEW_PID 54352
INFO_AFTER True TOKEN_ROTATED True
NO_RELOAD_MARKER T3_FINAL_MARKER BADGE_AFTER True
AFTER_PONG +PONG
MARKER_AT_END T3_FINAL_MARKER
DONE
```

`TOKEN_ROTATED` compares two 12-hex SHA-256 digests of the `/info` token; no raw token value is
printed, logged or persisted by the driver. The Vite `/@fs/` check above confirms this run used
the corrected published worker bundle. Ceilings: this is NOT a stock published Vite config, NOT
a restart of the published `owcGateway` plugin, NOT a production build, and NOT a claim that
no token exists in runtime memory. `BADGE` is the driver's substring check for `gateway on` in
the page header, not a printed header. `VITE_PID_UNCHANGED` is a single pid-file read. An
adversarial panel (`wf_01cf7c46-066`, 3 refuters + judge) returned 1 refuted / 2 not refuted on
the earlier mixed-bundle run and kept only this bounded claim; the refuted scope (stale worker
bundle) was then fixed and re-witnessed as W9/W10.

## W11 — TLS record crypto throughput (binary AEAD channel)

The old path sent each 16 KiB record across the capability boundary as canonical base64 in JSON, in
both directions: guest `b64enc(plaintext)` -> host `decodeBase64` -> noble AES-GCM -> host
`bytesToBase64` -> guest `b64dec`. `tls.aead.sealBytes`/`tls.aead.openBytes` carry the record body
as an `ArrayBuffer` and return one, so only the algorithm, key, nonce and AAD (tens of bytes) stay
in JSON. `docs/external-databases.md` had recorded about 1 MB/s for bulk TLS.

Verbatim, complete stdout of ONE offline run of `check-tls-throughput.mts`
(`verify/tls-final-portable-run.log`, 15 checks, floor 15). Absolute times differ between runs
with machine load, so no value below is a floor or a peak:

```
CHECK PASS the binary AEAD ops are reachable only through the binary registry
CHECK PASS binary seal answers raw bytes -- {"ok":true,"bytes":{"0":249,"1":109,"2":43,"3":245,"4":31,"5":148,"6":61,"7":55,"8":125,"9
CHECK PASS binary and base64 seal produce the identical ciphertext -- legacy=16400 binary=16400
CHECK PASS binary open returns the exact plaintext
CHECK PASS a corrupted tag is refused with the TLS error code
CHECK PASS a shorter-than-tag record is refused
CHECK PASS an oversize record is refused before the cipher runs
CHECK PASS a wrong-length key is refused
CHECK PASS an ordinary capability cannot be reached through the bytes channel
CHECK PASS a prototype-key operation name is refused -- {"ok":false,"code":"ERR_UNKNOWN_CAPABILITY","message":"unknown binary capability"}
CHECK PASS an oversize AAD is refused before decodeBase64 allocates -- {"ok":false,"code":"ERR_TLS_INVALID_ARG","message":"aad exceeds the size limit"}
CHECK PASS a normal 5-byte AAD still seals
BOUNDARY base64=222.2 ms binary=53.0 ms N=200 RATIO=4.188
CHECK PASS the boundary ratio is at least 1.5x in the same process -- base64=222.2 ms binary=53.0 ms ratio=4.188
CHECK PASS both boundary paths produce the identical ciphertext
RUN binary-aead BULK 4194304 bytes in 566 ms, waited 15 hash 890d2e20d123b9ec
CHECK PASS binary-aead: 4 MiB round trip completes with the same hash and byte count -- ms=566 hash=890d2e20d123b9ec want=890d2e20d123b9ec received=4194304 total=4194304

all checks passed
```

Verbatim, complete stdout of `check-tls-bridge-bound.mts`
(`verify/tls-final-bridge-bound.log`, 2 checks, floor 2):

```
CHECK PASS the bridge refuses an oversize binary payload before copying it -- code=ERR_TLS_INVALID_ARG capabilityReached=0
CHECK PASS the bridge refuses oversize JSON metadata before parsing it -- code=ERR_TLS_INVALID_ARG
```

Verbatim, complete stdout of `check-tls-fallback.mts`
(`verify/tls-final-fallback.log`, 3 checks, floor 3):

```
CHECK PASS a host without capBytesOut falls back to the base64 capability -- bytes=16400
CHECK PASS a host with capBytesOut uses the ArrayBuffer path -- calls=1
CHECK PASS codec and spine snippets contain no backtick or template interpolation
```

End-to-end A/B, both source trees imported into ONE Node process against the SAME TLS echo server
and gateway, alternating order so a warming machine cannot favour one side. Verbatim `RUN`/`MEDIAN`
lines from `verify/tls-final-ab.log` (19 checks with `OWC_TLS_BASELINE_TREE`):

```
RUN published BULK 4194304 bytes in 8716 ms, waited 15 hash 890d2e20d123b9ec
RUN binary-aead BULK 4194304 bytes in 882 ms, waited 15 hash 890d2e20d123b9ec
RUN binary-aead BULK 4194304 bytes in 777 ms, waited 15 hash 890d2e20d123b9ec
RUN published BULK 4194304 bytes in 7498 ms, waited 15 hash 890d2e20d123b9ec
MEDIAN published=8107 ms binary-aead=829.5 ms RATIO=9.773
```

Five A/B runs gave 10.887x, 12.599x, 13.006x, 10.437x and, on the final hardened tree, 9.773x
(`MEDIAN published=8107 ms binary-aead=829.5 ms`). All five had the same SHA-256
`890d2e20d123b9ec`. Absolute times move with machine load (the published side ranged from
5027 ms to 8107 ms), so the ratio moves with it: no single ratio is claimed as a peak.
`check-uplink-tls.mts`'s 6 MiB round trip went from 8307 ms on the published tree to 624 ms with
`OWC_LIVE=1` on the fixed tree, with the same SHA-256. Ceilings: these are within-run ratios on a
loaded machine (load average 80 during the baseline), not peak throughput, not a latency claim,
and not a browser witness.

An adversarial panel (`wf_0dd8235d-caf`, 3 refuters + judge) returned 2 REFUTED / 1 not
refuted and KILLED the frozen dry-run revision (which was never published). One refuted lens was
security, with four concrete gaps; the other was witness transcription (an abridged W11 line, a
stale count, two W12 overreads). All are fixed and witnessed before publication: the bridge bounds the payload
BEFORE copying the guest ArrayBuffer into the host heap (`MAX_BYTES_OUT_PAYLOAD`,
`check-tls-bridge-bound.mts`); AAD is bounded before `decodeBase64` allocates; the binary registry
uses `hasOwnProperty`, so a prototype-key op is refused; the guest falls back to the base64
capability when an older host bridge lacks `capBytesOut` (`check-tls-fallback.mts` runs the real
codec and spine snippets against both host shapes); the JSON metadata is bounded before
`JSON.parse`; and the binary path's refusal messages are fixed text rather than echoes of
guest-controlled names or operation strings. A second confirming panel (`wf_3ffd4037-4ea`) was stopped after one refuter returned REFUTED:
W11's fenced block mixed truncated lines from three suites and two runs while calling them
verbatim, the W1/W6 shadowed-gate literal used an earlier revision's floor, and the ledger quoted
a stale AGENTS.md byte count. Every quoted block in W1/W11/W12 is now whole lines verbatim from a
named log, the stale literals are corrected, and the AGENTS.md audit note says 29942 bytes (that figure is
historical to c2f08a46; this tree's AGENTS.md is 29958 bytes). The
tree was edited during that panel, so its verdict is not a judgement of this final revision. The QUIC guest bundle still uses the base64 `tls.aead.seal`/`open` ops and is NOT sped
up. TLS 1.2 is still refused; `OWC_LIVE=1` printed
`live registry.npmjs.org error ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION`. No claim about a green Next.js
dev/build follows from this.

## W12 — real Chrome on :5173 (the rebuilt worker bundle)

`:5173` served `packages/core/dist/worker-code.js`. Four real-Chrome sweeps are quoted below,
each from its own named `verify/*-rows.log`. No bundle-marker count is claimed for the
intermediate sweeps: the source was edited and rebuilt between them. The FINAL served bundle was
checked with a `/@fs/` fetch and had `capBytesOut` (`7`), `tls.aead.sealBytes` (`3`),
`typeof host.capBytesOut` (`3`), `MAX_BYTES_OUT_ARGS` (`2`) and exactly one
`function settleIO(`; the published tree's control bundle had zero binary markers. The playground
was restarted `--force` with the gateway on and a TLS 1.3 echo server on
`host.docker.internal:5592`; every run used the same command and the same fixture. The browser
driver joins xterm rows onto one `FULL_TERM` line with ` | ` in the original
`verify/tls-browser-*.log` files; the `*-rows.log` files extract those rows one per line (the
flattened logs remain).
Verbatim, whole lines from `verify/tls-browser-sizes-rows.log` (the rebuilt bundle):

```
ZZSIZE 65536 in 70 ms hash 510b126e1d4ced49
ZZSIZE 262144 in 84 ms hash fc605e6085911250
ZZSIZE 1048574 in 243 ms hash d4b2d87a63f8d35b
ZZALLDONE
```

Verbatim, whole lines from `verify/tls-browser-sizes-baseline-rows.log` (the published tree):

```
ZZSIZE 65536 in 110 ms hash 510b126e1d4ced49
ZZSIZE 262144 in 285 ms hash fc605e6085911250
ZZSIZE 1048574 in 1072 ms hash d4b2d87a63f8d35b
ZZALLDONE
```

Same hashes on both trees; 1 MiB round trip 1072 -> 243 ms (4.4x) in real Chrome. Verbatim, whole lines from `verify/tls-browser-sizes-hardened-rows.log` (after the first hardening
pass):

```
ZZSIZE 65536 in 187 ms hash 510b126e1d4ced49
ZZSIZE 262144 in 135 ms hash fc605e6085911250
ZZSIZE 1048574 in 426 ms hash d4b2d87a63f8d35b
ZZALLDONE
```

Verbatim, whole lines from `verify/tls-browser-final-rows.log` (the final two-step-rebuilt bundle,
after the fixed-text errors and the JSON metadata bound):

```
ZZSIZE 65536 in 77 ms hash 510b126e1d4ced49
ZZSIZE 262144 in 93 ms hash fc605e6085911250
ZZSIZE 1048574 in 289 ms hash d4b2d87a63f8d35b
ZZALLDONE
```

The three hashes are identical in all four sweeps. Absolute times move with machine load; the
published-tree control was not re-run in either hardened pass, so no hardened/browser ratio is
claimed. A small `tls.connect` with
`rejectUnauthorized:false` printed
`ZZSECURE TLSv1.3 | ZZECHO ping | ZZFINISHED` on the rebuilt bundle, so the TLS 1.3 handshake and
record path work in the browser. `rejectUnauthorized:false` DISABLES certificate verification, so
this is NOT a certificate-validation witness; `check-uplink-tls.mts` (with a CA) is that witness.

HELD, and a pre-existing failure rather than a regression: a 4 MiB round trip in the browser ends
with `ZZERROR ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC decryption failed or bad record mac` on
BOTH trees. The published tree's bundle has zero binary AEAD markers, so the failure cannot come
from this change; the fixture's cumulative receive counter logged `CONN received=8388624`
across several connections before the inbound record error, so outbound bytes did reach the
server. That counter is cumulative, not a per-connection byte count. The 6 MiB and 4 MiB Node-hosted round trips in W11 and
`check-uplink-tls.mts` pass with the same hash, so this is specific to a large in-browser transfer
and is filed, not fixed. No 4 MiB real-Chrome throughput claim is made.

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

## W13: streaming FETCH/FETCH_HEAD, offline

The recursive agent-swarm workflow `wf_fd0f8ac9-541` (7 orient lanes, nested three-lens
verification cells, 3 independent design approaches and 3 judges, 4 discovery angles, critic)
researched this surface READ-ONLY on the published tree `c2f08a46`. Its design judges ranked a
separate loopback-ingress design highest on operability; that design keeps `FETCH`/`FETCH_HEAD`
RESERVED. The user's literal request was to implement those frames, so the shipped route is the
authenticated-wire design instead. No swarm verdict is claimed as an endorsement of the shipped
route, and no swarm agent edited the implementation tree.

`node scripts/check-uplink-gate.mjs` in `packages/core` on the implementation tree (complete
stdout, every line verbatim):

```
PASS uplink-protocol exit=0
PASS ca-roots exit=0
PASS check-gateway exit=0 pass=202 (floor 202) fail=0 held=0
PASS check-wire exit=0 pass=60 (floor 60) fail=0 held=0
PASS check-inbound exit=0 pass=32 (floor 32) fail=0 held=0
PASS check-gateway-fetch exit=0 pass=28 (floor 28) fail=0 held=0
PASS check-gateway-fixes exit=0 pass=34 (floor 34) fail=0 held=0
PASS check-gateway-fetch-stream exit=0 pass=37 (floor 37) fail=0 held=0
PASS check-uplink-fetch exit=0 pass=21 (floor 21) fail=0 held=0
PASS check-http-wire-route exit=0 pass=15 (floor 15) fail=0 held=0
PASS check-uplink exit=0 pass=16 (floor 16) fail=0 held=0
PASS check-uplink-guest exit=0 pass=18 (floor 18) fail=0 held=0
PASS check-uplink-inbound exit=0 pass=49 (floor 49) fail=0 held=0
PASS check-uplink-fixes exit=0 pass=17 (floor 17) fail=0 held=0
PASS check-virtual-nic exit=0 pass=29 (floor 29) fail=0 held=0
PASS check-cluster-namespace exit=0 pass=15 (floor 15) fail=0 held=0
PASS check-container-bridge exit=0 pass=7 (floor 7) fail=0 held=0
PASS check-gateway-fetch-bounds exit=0 pass=6 (floor 6) fail=0 held=0
PASS check-uplink-tls exit=0 pass=9 (floor 9) fail=0 held=0
PASS check-tls-throughput exit=0 pass=15 (floor 15) fail=0 held=0
PASS check-tls-bridge-bound exit=0 pass=2 (floor 2) fail=0 held=0
PASS check-tls-fallback exit=0 pass=3 (floor 3) fail=0 held=0
uplink gate: 22 suites, 0 failed, 0 held
all uplink checks ran and passed
```

`tsx scripts/check-gateway-fetch-stream.mts` in `packages/gateway` (whole lines, abridged selection
of its 37 checks; the full log is the check's own stdout):

```
CHECK PASS WELCOME: the fetch feature is advertised
CHECK PASS FETCH_HEAD: one head frame with a decodable FetchHead
CHECK PASS CREDIT stall: at most one window of DATA arrives before CREDIT -- bytes=2048
CHECK PASS CREDIT: full 120 KiB body arrives byte-identically after grants
CHECK PASS request body: 32 KiB sent over the CREDIT window
CHECK PASS request body: upstream echoed the exact request bytes
CHECK PASS redirect: every hop is re-judged (a 302 to the metadata address is refused)
CHECK PASS early CLOSE: the unanswered upstream requests are aborted -- before=2 after=0
CHECK PASS coexistence: the buffered JSON endpoint still answers 200
```

`tsx scripts/check-uplink-fetch.mts` in `packages/core` (whole lines, abridged selection of its 21
checks):

```
CHECK PASS CREDIT stall: no more than one window is delivered without consumed() -- bytes=2048
CHECK PASS CREDIT: consumed() releases the rest of a 100 KiB body -- bytes=102400
CHECK PASS duplex: 40 KiB request body was streamed over CREDIT and echoed byte-identically -- bytes=40960
CHECK PASS policy: a blocked address closes as EACCES with no head -- {"code":"EACCES","message":"EPOLICY the fetch could not be completed"}
CHECK PASS session replacement: the live exchange fails exactly once -- {"code":"ECONNRESET","message":"the gateway configuration changed"}
```

`tsx scripts/check-http-wire-route.mts` in `packages/core` (whole lines, abridged selection of its
15 checks):

```
CHECK PASS wire arm: the buffered POST endpoint was NOT used -- calls=0
CHECK PASS wire arm: a 64 KiB streaming request body is echoed byte-identically
CHECK PASS forced:tls-options stays a gateway decision and reaches the wire arm -- status=200 endpointCalls=0
CHECK PASS fallback: an old session uses the buffered POST endpoint exactly once -- delta=1
CHECK PASS EACCES invariant: a gateway decision with no config is still EACCES -- EACCES
```

Claim ceilings: these are OFFLINE, Node-hosted checks over real loopback sockets and a real
gateway/WebSocket. No real-Chrome streaming witness is claimed. `executeFetch` still buffers the
upstream response at `MAX_FETCH_BODY_BYTES` before streaming it over the wire, so unbounded
upstream response streaming is NOT claimed. Request-body CREDIT is granted when bytes are
BUFFERED into a bounded cap (`min(MAX_FETCH_BODY_BYTES, maxFetchBodyBytes)`, 11 MiB by default),
not on consumed-driven backpressure; a `body: true` FETCH that never sends END is failed as
Timeout by `fetchRequestTimeoutMs`. The buffered endpoint, the route decision's EACCES
invariant and the existing 17 suites are unchanged.

## W14: Redis/ioredis driver, offline

`tsx scripts/check-redis-driver.mts` in `packages/core` installs the offline `ioredis` 6.1.0 tree
into a Node-hosted guest, drives a real gateway and an in-process RESP fixture (whole lines,
abridged selection of its 13 checks):

```
CHECK PASS the offline ioredis package tree is installed into the guest by explicit path -- files=83 packages=7
CHECK PASS PING over guest net -> real gateway -> RESP fixture answers PONG -- PING PONG
CHECK PASS a 200-command ioredis pipeline returns 200 ordered results -- PIPE 200 true
CHECK PASS SUBSCRIBE is acknowledged by the RESP3 push frame -- SUBSCRIBE 1
CHECK PASS a refused private address is EACCES with the policy reason and never reaches the fixture -- DENIED EACCES reason
```

This is an in-process RESP fixture, NOT a real Redis 8 engine and NOT a real-Chrome run; W2's
`REDIS_OK from-chrome` is a prior published witness. No new driver code was written: `pg`,
`ioredis` and `nats` already run through guest `net` -> uplink -> gateway. The suite needs the
offline `OWC_DB_PACKAGES` tree and prints `HELD` with exit code 2 when it is absent, so it is
deliberately NOT registered in the reproducible gate.

## W15: virtual NIC, cluster namespace, Rust/WASM measurement

`tsx scripts/check-virtual-nic.mts` gives 29 checks; `examples/virtual-nic/live-nic.mts` gives a
live gateway-minted `<label>.localhost` hostname, a NIC-bound proxy and one host-side HTTP request
to that hostname (6 checks). Neither is a real-Chrome tab request; the example's README carries the
exact browser-side navigation steps. `tsx scripts/check-cluster-namespace.mts` gives 15 checks
against host Node 24.15.0's `node:cluster` namespace and prints two residual gaps honestly: the
preserved historical `worker` key leaves the guest one key longer than the host, and the guest
`Worker` aliases the parent-side `cpChildClass()` constructor (name/arity differ; a child's
`cluster.worker` is not an instance of it). This fixes the casing residual only, not the wider
`owc-esm-builtin-namespace-surface` row.

A READ-ONLY Rust/WASM lane measured a 418-byte `no_std` wasm32 header codec against the existing
JS `encodeFrame` in one Node process (`N=200000`, 16 KiB body): JS header 356.5 ns/op, WASM call
20.9 ns/op, but the realistic WASM boundary (copy in, call, copy out) 5033.1 ns/op vs JS full
encode 4733.9 ns/op; initial linear memory 1 MiB. The repo has no Cargo.toml, Rust source, .wasm
artifact or Rust build/CI step. Verdict: NOT faster and not more efficient end to end, so no Rust
code was added. These are load-dependent within-run numbers on a loaded host, NOT peak throughput
and NOT browser/QuickJS timings; no speedup of the host-side noble AES-GCM was measured.

## Not witnessed here

A 4 MiB TLS round trip in real Chrome (fails on both trees, W12), a hidden or throttled browser tab, two concurrent browser tabs sharing one gateway, a
production `vite build`, a browser-driven WebSocket `101` upgrade, a raw-TCP bridge port in a
browser, a real-Chrome streaming FETCH/FETCH_HEAD round trip (W13 is offline only), a restart of the published Vite-plugin
gateway that keeps the same page (Vite's dev client reloads it; only the standalone CLI route in
W10 kept a page), a browser page with no token anywhere in runtime memory, TLS 1.2, UDP, a driver
other than `pg`/`ioredis`, the QuickJS ALS invariant (Next 16 dev/prerender), Fast Refresh
`/_next/hmr`, the dev `Date.now()` prerender error, `next build` with Tailwind pieces, and the
>=95% corpus gate. See
[known-limitations.md](known-limitations.md).
